#!/usr/bin/env python3
"""Local Chromium smoke for the PNG renderer and the favorites-only picture frame.

Run on Linux after npm ci, with Chromium and Python Playwright installed.
Uses a disposable DSH home, three synthetic color cards, no sensors or live art.
"""

import importlib
import json
import os
from pathlib import Path
from shutil import which
import subprocess
import sys
import tempfile
import threading
from unittest.mock import patch

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DISPLAY = ROOT / "modules/room-station/display"

# Same decoder and album export used by the draw plugin. No arbitrary image import.
CARDS = """
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePaths, imageDecoder } from './addons/character-draw/draw-engine.mjs';
import { handleAlbumRoute } from './addons/character-draw/album.mjs';
const paths = resolvePaths({ dshHome: process.env.DSH_HOME });
const operation = process.argv[1];
async function api(name, body) {
  return await handleAlbumRoute({ method: body ? 'POST' : 'GET', path: '/album/' + name,
    req: {}, res: { setHeader() {} }, url: new URL('http://localhost/'), sameOrigin: () => true,
    readBody: () => JSON.stringify(body), send(code, data) {
      if (code !== 200) throw new Error(data.error);
      return data;
    }
  }, paths);
}
if (operation === 'enable') {
  mkdirSync(paths.generatedDir, { recursive: true });
  for (const [i, color] of ['#ff0000', '#00ff00', '#0000ff'].entries()) {
    const png = await imageDecoder()({ create: { width: 90, height: 140, channels: 3, background: color } })
      .withMetadata({ orientation: i === 1 ? 6 : 1 }).png().toBuffer();
    writeFileSync(join(paths.dshHome, i + '.png'), png);
    if (i < 2) writeFileSync(join(paths.generatedDir, 'test-chat-20250101-000000-000' + i + '.png'), png);
  }
  for (const { id } of (await api('list')).items) await api('favorite', { id, favorite: true });
}
await api('frame', { enabled: operation === 'enable', intervalSeconds: 10 });
"""


def cards(enabled):
    subprocess.run(["node", "--input-type=module", "-e", CARDS, "enable" if enabled else "disable"],
                   cwd=ROOT, check=True)


def check_display(browser, run, frame_only):
    blocked, errors, requests = [], [], []
    with patch.object(run, "HostMetrics") as metrics, patch.object(run, "WorkstationMetrics") as desktop:
        metrics.return_value.snapshot.return_value = {}
        desktop.return_value.snapshot.return_value = {}
        with run.AvatarServer(("127.0.0.1", 0)) as server:
            worker = threading.Thread(target=server.serve_forever, args=(.05,), daemon=True)
            worker.start()
            page = browser.new_page(viewport={"width": 1280, "height": 720})
            page.set_default_timeout(6000)

            def local(route):
                url = route.request.url
                if url.startswith(server.origin + "/"):
                    requests.append(url.removeprefix(server.origin))
                    return route.continue_()
                blocked.append(url)
                return route.abort()

            page.route("**/*", local)
            page.on("pageerror", lambda error: errors.append(str(error)))
            try:
                target = server.origin + "/?control&kiosk&view=full"
                if frame_only:
                    page.goto(target, wait_until="domcontentloaded")
                else:
                    # /events responds only after the real subscriber has been registered.
                    with page.expect_response(server.origin + "/events") as stream:
                        page.goto(target, wait_until="domcontentloaded")
                    assert stream.value.ok
                page.wait_for_function("() => window.zhaoyue !== undefined")
                slide = page.locator("#album-frame")
                slide.wait_for(state="visible")
                size = slide.evaluate("x => [x.naturalWidth, x.naturalHeight]")
                assert size in ([90, 140], [140, 90])
                if frame_only:
                    assert not page.locator(".panel").is_visible()
                    assert not any(url.startswith(("/metrics", "/model/", "/sprite.js")) for url in requests)
                    before = slide.get_attribute("src")
                    page.wait_for_function("src => document.getElementById('album-frame').src !== src",
                                           arg=before, timeout=16000)
                    slide.wait_for(state="visible")
                    # Photos honour rotation, while avatar frames share the
                    # authored pixel canvas on the desktop and in the room.
                    assert slide.evaluate("x => [x.naturalWidth, x.naturalHeight]") == size[::-1]
                    cards(False)
                    slide.wait_for(state="hidden")
                else:
                    def color(index):
                        page.wait_for_function("""n => document.querySelector('canvas').getContext('2d')
                          .getImageData(675, 500, 1, 1).data[n] > 240""", arg=index)

                    page.wait_for_function("() => document.querySelector('#assistant-name').textContent === 'Test'")
                    color(0)
                    server.send_command("dialogue", {"phase": "listening", "speaker": None, "text": ""})
                    color(1)
                    slide.wait_for(state="hidden")
                    server.send_command("dialogue", {"phase": "speaking", "mood": "happy",
                                                     "speaker": "assistant", "text": "Test"})
                    server.send_command("mouth", .65)
                    color(2)
                    server.send_command("mouth", 0)
                    color(0)
                    server.send_command("dialogue", {"phase": "idle", "speaker": None, "text": ""})
                    slide.wait_for(state="visible")
                    assert page.locator(".panel").is_visible()
                    assert page.evaluate("() => !window.PIXI")
                assert not any(url.startswith("/vendor/") for url in requests)
                assert not errors and not blocked, (errors, blocked)
            finally:
                page.close()
                server.shutdown()
                worker.join(1)


def main():
    with tempfile.TemporaryDirectory(prefix="display-smoke-") as temp, sync_playwright() as runtime:
        root = Path(temp)
        cfg = root / "config.json"
        (root / "demo.sprite.json").write_text(json.dumps({
            "version": 1, "idle": "0.png", "listening": "1.png", "moods": {"happy": {"talk": "2.png"}},
        }))
        sys.path.insert(0, str(DISPLAY))
        browser = runtime.chromium.launch(executable_path=which("chromium"), headless=True)
        try:
            with patch.dict(os.environ, {"PATH": os.environ["PATH"], "HOME": temp, "DSH_HOME": temp,
                                        "ZHAOYUE_CONFIG": str(cfg), "LANG": "C.UTF-8"}, clear=True):
                cards(True)
                for frame_only in (False, True):
                    display = {"assistantName": "Test", "modelPath": "demo.sprite.json", "frameOnly": frame_only}
                    cfg.write_text(json.dumps({"room": {"display": display}}))
                    run = importlib.reload(sys.modules["run"]) if "run" in sys.modules else importlib.import_module("run")
                    check_display(browser, run, frame_only)
                    print("PASS", run.RENDERER, flush=True)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
