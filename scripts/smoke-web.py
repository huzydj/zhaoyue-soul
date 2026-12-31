#!/usr/bin/env python3
"""Run an isolated DSH Web chat against a fake local OpenAI SSE endpoint.

Requires Node 24, Chromium and the Playwright Python package. Run explicitly with
python3 scripts/smoke-web.py [--addons] [--models] [--demo] [--upgrade-from /old/checkout] [--node /path/to/node] [--chromium /path/to/chromium].
"""

import argparse
from base64 import b64decode
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
from shutil import which
import signal
import socket
import sqlite3
import subprocess
import tempfile
from threading import Thread
import time
from urllib.parse import urlsplit
from uuid import uuid4

try:
    from playwright.sync_api import Error as BrowserError, sync_playwright
except ImportError:
    raise SystemExit("Install the Playwright Python package and Chromium for this optional test.")

ROOT = Path(__file__).resolve().parents[1]
QUESTION = "web-owner-test-92803"
ANSWER = "web-owner-reply-30125"
ROOM_QUESTION = "room-owner-test-25365"
ROOM_ANSWER = "room-owner-reply-81725"
KEY = "offline-DSH-test-key"


def check(ok, message):
    if not ok:
        raise SystemExit("Web smoke failed: " + message)


class Completions(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def background(self):
        if self.headers.get("x-api-key") != "offline-background-key":
            self.send_error(403)
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if payload["model"] != "deepseek-flash" or payload.get("tools"):
            self.send_error(400)
            return
        cap = payload.get("max_tokens")
        self.server.background_caps.append(cap)
        limited = cap in (1500, 8000)
        text = "incomplete" if limited else '{"diary":"offline-background-answer","topics":[]}'
        chunks = [
            dict(type="message_start", message=dict(id="mock", role="assistant", content=[], usage=dict(input_tokens=7))),
            dict(type="content_block_start", index=0, content_block=dict(type="text", text="")),
            dict(type="content_block_delta", index=0, delta=dict(type="text_delta", text=text)),
            dict(type="content_block_stop", index=0),
            dict(type="message_delta", delta=dict(stop_reason="max_tokens" if limited else "end_turn"), usage=dict(output_tokens=4)),
            dict(type="message_stop"),
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for event in chunks:
            self.wfile.write(("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n").encode())

    def do_POST(self):
        if self.path.startswith("/preview-only"):
            self.server.drawing_calls += 1
            self.send_error(400)
            return
        if self.path == "/v1/messages":
            self.background()
            return
        if self.path != "/v1/chat/completions" or self.headers.get("Authorization") != "Bearer " + KEY:
            self.send_error(403)
            return
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        tools = {t["function"]["name"] for t in payload.get("tools", [])}
        # DSH also asks the model for a session title. Give that request a distinct reply.
        text = "offline-seed-answer" if tools else "offline-title"
        messages = json.dumps(payload["messages"])
        if tools and "web-create-session-1325" in messages and QUESTION not in messages:
            self.server.unbound_calls.append(tools)
        if tools and (QUESTION in messages or ROOM_QUESTION in messages):
            self.server.owner_tools.append((payload["model"], json.dumps(payload["tools"], separators=(",", ":"))))
        if ROOM_QUESTION in messages and tools:
            self.server.room_calls.append(tools)
            self.server.room_saw_web = QUESTION in messages and ANSWER in messages
            text = ROOM_ANSWER
        elif QUESTION in messages and tools:
            self.server.owner_calls.append(tools)
            text = ANSWER
        base = dict(id=f"chatcmpl-offline-{len(self.server.owner_calls)}", created=int(time.time()), model=payload["model"])
        message = {"role": "assistant", "content": text}
        finish_reason = "stop"
        if text == ANSWER and "room_sensors" in tools:
            if len(self.server.owner_calls) == 1:
                finish_reason = "tool_calls"
                message = {"role": "assistant", "tool_calls": [{
                    "index": 0, "type": "function", "id": "call_sensor_test",
                    "function": {"name": "room_sensors", "arguments": "{}"},
                }]}
            else:
                results = [m["content"] for m in payload["messages"]
                           if m.get("role") == "tool" and m.get("tool_call_id") == "call_sensor_test"]
                self.server.sensor_read = len(results) == 1 and json.loads(results[0]).get("status") == "unconfigured"
        self.send_response(200)
        if payload.get("stream"):
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for delta, finish in [(message, None), ({}, finish_reason)]:
                chunk = dict(base, object="chat.completion.chunk", choices=[dict(index=0, delta=delta, finish_reason=finish)])
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            result = dict(base, object="chat.completion", choices=[dict(index=0, message=message, finish_reason=finish_reason)])
            self.wfile.write(json.dumps(result).encode())


@contextmanager
def temporary_web(home, node, port, addons, models=False, *, checkout=ROOT):
    # A separate instance.json also prevents the launcher from reading the checkout's .env.
    config = home / "instance.json"
    bridge_port = None
    if addons:
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            bridge_port = reservation.getsockname()[1]
        config.write_text(json.dumps({
            "bridge": {"enabled": True, "host": "127.0.0.1", "port": bridge_port},
            "dsh": {"bundles": {}},
            "addons": {"sensor-provider-example": True, "deep-video": {"mode": "auto"}, "character-draw": True},
            "siwc": True,
        }))
    else:
        config.write_text("{}")
    if models:
        # Exercise the same notification path as an extension, without an account
        # or an externally accessible fixture endpoint.
        fixture = home / "notice-fixture"
        fixture.mkdir()
        (fixture / "package.json").write_text(json.dumps({
            "name": "@fixture/notices", "type": "module", "main": "./index.mjs",
            "dsh": {"bundle": {"patch": "./cordis.patch.yml"}},
        }))
        (fixture / "cordis.patch.yml").write_text("- insert:\n    - id: synthetic-notices\n      name: '@fixture/notices'\n")
        (fixture / "index.mjs").write_text("""
export const name = 'synthetic-notices';
export const inject = ['fishSoulGateway'];
export function apply(ctx) {
  const gateway = ctx.get('fishSoulGateway');
  const notices = gateway.ownerNotices;
  let staged = false;
  // Use the real binding and temporary recap store under this test HOME.
  ctx.on('agent/inbox/claimed', ({ agent }) => {
    if (staged) return;
    const row = gateway.ownerAnchorSession();
    if (row?.session_id !== agent.id) return;
    gateway.soul.pendingShares.stage({
      ownerId: 'user:master', sessionId: agent.id, channelId: row.channel_id, bindingId: row.id
    }, '00000000-0000-4000-8000-000000000001', '临时共享小结', {
      reason: 'closed', startedAt: Date.now() - 61_000
    });
    staged = true;
  });
  notices.report('device.synthetic', '模拟设备暂时离线');
  notices.report('plugin.synthetic', '模拟插件加载错误');
  notices.report('plugin.synthetic', null, { label: '模拟插件' });
}
""")
        data = json.loads(config.read_text())
        data["dsh"] = {"bundles": {"@fixture/notices": "./notice-fixture"}}
        data["providers"] = {"extra": {"apiKeyEnv": "TEST_EXTRA_KEY", "baseURL": f"http://127.0.0.1:{port}/v1",
                                       "models": [{"id": "local-extra"}]}}
        data["core"] = {"backgroundModels": {"tasks": {"diary": {
            "api": {"provider": "deepseek-official", "model": "deepseek-flash"}, "hostFallback": False
        }}}}
        if addons:
            # Exercise Web's preset switch on binding, without contacting a search provider.
            data["addons"]["web-search-routing"] = True
            data["core"]["tools"] = {"web": {"enabled": True, "provider": "host", "perDay": 2}}
        config.write_text(json.dumps(data))
    guard = home / "network.cjs"
    guard.write_text("""
const net = require('node:net');
const connect = net.Socket.prototype.connect;
const port = new URL(process.env.ZHAOYUE_API_BASE_URL).port;
// Observe attempts at the transport boundary. The first ignores its timeout
// until cancelled, and the second succeeds. Neither can reach a real account.
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const first = String(url).startsWith('https://api.search.brave.com/');
  if (!first && url !== 'https://api.tavily.com/search') return originalFetch(url, options);
  require('node:fs').appendFileSync(process.env.HOME + '/attempts', first ? 'A' : 'B');
  if (first) return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
  return Promise.resolve(Response.json({ results: [{ title: 'Offline sample', url: 'https://article.example/' }] }));
};
net.Socket.prototype.connect = function (...args) {
  const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
  const model = opts.host === '127.0.0.1' && String(opts.port) === port;
  if (!model && !opts.path?.startsWith(process.env.HOME + '/'))
    throw new Error('Smoke test blocks outbound connections');
  return connect.apply(this, args);
};
""")
    env = {
        "HOME": str(home), "PATH": str(Path(node).parent) + os.pathsep + os.environ["PATH"],
        "DSH_HOME": str(home / "state"), "ZHAOYUE_CONFIG": str(config),
        "ZHAOYUE_API_BASE_URL": f"http://127.0.0.1:{port}/v1", "ZHAOYUE_API_KEY": KEY,
        "LANG": "C.UTF-8", "CI": "true", "OTEL_SDK_DISABLED": "true",
        "NODE_OPTIONS": f'--require="{guard}"',
    }
    if models:
        env.update(DEEPSEEK_BASE_URL=f"http://127.0.0.1:{port}/v1", DEEPSEEK_API_KEY="offline-background-key",
                   TEST_EXTRA_KEY=KEY)
    subprocess.run([node, "scripts/init.mjs", "--dsh-home", env["DSH_HOME"]], cwd=checkout, env=env,
                   timeout=20, check=True, stdout=subprocess.DEVNULL)
    with launched_web(home, [node, "scripts/start.mjs", "--host", "127.0.0.1", "--port", "0"], env, bridge_port, checkout=checkout) as url:
        yield url, bridge_port


@contextmanager
def launched_web(home, command, env, bridge_port=None, *, checkout=ROOT):
    # DSH prints an authenticated URL. Keep the entire log in the temporary directory.
    log = home / "start.log"
    with log.open("w") as output:
        web = subprocess.Popen(command, cwd=checkout, env=env, stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            for _ in range(300):
                logs = log.read_text(errors="replace")
                url = re.search(r"dsh web: (http://127\.0\.0\.1:\d+/\S*)", logs)
                # Only present credentials once this instance confirms ownership of the port.
                if url and (not bridge_port or f"[desktop-companion] listening on 127.0.0.1:{bridge_port}" in logs):
                    yield url[1]
                    return
                if web.poll() is not None:
                    break
                time.sleep(0.1)
            check(False, "DSH Web or the requested bridge did not start on loopback")
        finally:
            if web.poll() is None:
                os.killpg(web.pid, signal.SIGTERM)
                try:
                    web.wait(5)
                except subprocess.TimeoutExpired:
                    os.killpg(web.pid, signal.SIGKILL)
                    web.wait()


def panel_api(page, path, body=None):
    return page.evaluate("""async ([path, body]) => (await fetch('/api/plugins/fish-soul/' + path,
        body === null ? {} : { method: 'POST', headers: {'content-type':'application/json'},
        body: JSON.stringify(body) })).json()""", [path, body])


def verify_addons(page, home, port):
    status = panel_api(page, "siwc/status").get("siwc", {})
    check(status.get("available") and not any(status.get(k) for k in ("connected", "pending", "enabled", "modelReady")),
          "expected an installed but disconnected subscription plugin")
    check(status.get("mainForwardConfigured") is False, "new instances must not imply a configured SSH workstation")
    video = panel_api(page, "channels/state")["bili"]["browse"]["videoPolicy"]
    check(video["mode"] == "auto" and not video["direct"] and video["maxSheets"] == 6 and "base" not in video,
          "unexpected owner video policy")
    sensors = panel_api(page, "sensors/state").get("providers", [])
    check(any(p.get("toolName") == "room_sensors" and p.get("data", {}).get("status") == "unconfigured"
              for p in sensors), "expected an unconfigured sensor provider")

    return verify_bridge(home, port)


def verify_bridge(home, port):
    desktop = (home / "state/desktop-pet.token").read_text().strip()
    room = (home / "state/room-voice.token").read_text().strip()
    for path, own, other in [("/v1/health", desktop, room), ("/v1/room/health", room, desktop)]:
        for token, expected in [(own, 200), (other, 401)]:
            with closing(HTTPConnection("127.0.0.1", port, timeout=5)) as bridge:
                bridge.request("GET", path, headers={"Authorization": "Bearer " + token})
                response = bridge.getresponse()
                check(response.status == expected, f"unexpected authentication result for {path}")
                if expected == 200:
                    health = json.load(response)
                    check(all(health.get(k) for k in ("owner", "gateway", "plugins")) and
                          "room_sensors" in health.get("addons", []), f"unexpected bridge status for {path}")


    # Simulate the verifier only inside this fresh instance. Exercise the real
    # bridge, owner binding, DSH inbox, shared tool declarations and receipt store.
    request = str(uuid4())
    path = "/v1/room/requests/" + request

    def room_call(body=None):
        with closing(HTTPConnection("127.0.0.1", port, timeout=5)) as client:
            headers = {"Authorization": "Bearer " + room, "Content-Type": "application/json"}
            client.request("GET" if body is None else "PUT", path, None if body is None else json.dumps(body), headers)
            response = client.getresponse()
            return response.status, json.load(response)

    check(room_call({"text": ROOM_QUESTION})[0] == 403, "room admitted a request without a voice match")
    payload = {"text": ROOM_QUESTION, "voiceAuth": {"verified": True, "mode": "wake", "score": 0.85, "threshold": 0.7}}
    code, receipt = room_call(payload)
    for _ in range(150):
        if code != 202:
            break
        time.sleep(.1)
        code, receipt = room_call()
    check(code == 200 and receipt.get("status") == "completed" and receipt.get("answer") == ROOM_ANSWER,
          "room followup did not reach the Web owner session")
    check(room_call(payload) == (code, receipt), "a repeated room request changed its receipt")
    check(room_call(dict(payload, text="different"))[0] == 409, "a conflicting room body was accepted")
    return request


def select_category(page, name):
    # Overview shortcuts can have the same label as the navigation buttons.
    menu = page.get_by_role("navigation", name="设置分类", exact=True)
    menu.get_by_role("button", name=name, exact=True).click()


def choose(page, label, option):
    page.get_by_label(label, exact=True).click()
    # The portal mounts after the trigger click. A collapsed details row can
    # already have the same text before the menu is present.
    page.get_by_role("menu").get_by_text(option, exact=True).click()


def verify_guide(page, bound):
    data = panel_api(page, "onboarding/state")
    required = {s["id"]: s["done"] for s in data["steps"] if not s["optional"]}
    check(data["done"] == bound and required == {"model": True, "session": bound},
          "onboarding must require only the model and owner binding")
    page.get_by_role("button", name="伙伴", exact=True).first.click()
    panel = page.locator(".fs")
    guide = panel.locator(".fs-onboarding")
    if not bound:
        guide.get_by_text("开始 · 1/2").wait_for()
        guide.get_by_text("只用 Web 即可。").wait_for()
        page.get_by_text("offline-title", exact=True).first.click()
        panel.wait_for(state="hidden")
        return
    panel.get_by_role("button", name="使用引导", exact=True).click()
    guide.get_by_text("基础就绪 · 2/2").wait_for()
    for label in ("接入 QQ 私聊", "接入 B 站私信", "开启桌宠接入", "接入房间语音桥"):
        guide.locator(".fs-item").filter(has_text=label).get_by_text("可选", exact=True).wait_for()
    guide.get_by_text("进阶功能", exact=True).click()
    guide.get_by_role("button", name="抖音").wait_for()
    panel.get_by_role("button", name="返回设置", exact=True).click()


def verify_notices(page):
    feed = page.get_by_role("region", name="系统通知", exact=True)
    feed.get_by_text("1 项未恢复", exact=True).wait_for()
    with page.expect_response(lambda r: r.url.endswith("/inspector/owner-notices")) as response:
        feed.get_by_text("查看记录", exact=True).click()
    rows = response.value.json()["items"]
    check(len(rows) == 2 and all(row["notice"] == "muted" for row in rows),
          "notifications must remain visible without QQ")
    feed.get_by_text("共 2 条。").wait_for()
    choose(page, "全部投递状态", "投递结果未知")
    feed.get_by_text("没有符合条件的记录。").wait_for()
    choose(page, "全部投递状态", "仅面板记录")
    choose(page, "全部事件", "已恢复")
    feed.locator("summary").filter(has_text="插件 · 已恢复").click()
    feed.get_by_text("模拟插件加载错误", exact=True).wait_for()
    feed.get_by_text("恢复时间").wait_for()
    choose(page, "全部来源", "设备")
    feed.get_by_text("没有符合条件的记录。").wait_for()
    choose(page, "全部事件", "全部事件")
    choose(page, "全部时间", "近 24 小时")
    feed.locator("summary").filter(has_text="设备 · 未恢复").click()
    feed.get_by_text("模拟设备暂时离线", exact=True).wait_for()


def verify_routes(page, room):
    # All conversations are complete. Change only the configuration preview,
    # never invoke ACP, then restore API mode before continuing the smoke test.
    def change(action):
        with page.expect_response(lambda r: r.url.endswith("/behavior/state")) as state:
            with page.expect_response(lambda r: r.url.endswith("/chat-models/config")) as response:
                action()
            check(response.value.json()["ok"], "chat route change rejected")
        return state.value.json()["chatModels"]

    scope = page.locator(".fs-model-routes").filter(has_text="配置与回退顺序")
    api = "首选 · primary / deepseek-flash"
    scope.get_by_text(api, exact=True).first.wait_for()
    # At 480px the expanded host sidebar can leave just 166px for settings.
    overflow = page.locator(".fs-host").evaluate("""host => {
        const saved = host.style.width;
        try {
            host.style.width = '166px';
            const controls = host.querySelectorAll('.fs-group-tab, .fs-main, .fs-group-head, .fs-seg-btn');
            return Array.from(controls).filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 2)
                .map(n => n.className);
        } finally { host.style.width = saved; }
    }""")
    check(not overflow, f"narrow model settings overflowed {overflow}")
    current = panel_api(page, "behavior/state")["chatModels"]["ownerBrain"]
    check(current["route"] == "api" and current["last"]["channel"] == ("room" if room else "web"),
          "incorrect last chat channel")
    if room:
        page.get_by_role("button", name="开始登录", exact=True).wait_for()
        check(not page.get_by_role("button", name="主力机连接 ChatGPT", exact=True).count(),
              "unexpected automatic workstation login without a configured target")
    calls = {item["source"]: item for item in current["calls"]}
    for source, label in ([("web", "Web 主聊"), ("room", "房间语音")] if room else [("web", "Web 主聊")]):
        receipt = calls[source]
        check(receipt["route"] == "api" and receipt["tier"] == "primary" and receipt["status"] == "success"
              and receipt["provider"] == "primary" and receipt["model"] == "deepseek-flash"
              and receipt["finishedAt"] >= receipt["at"], "incorrect foreground receipt for " + source)
        scope.locator(".fs-row").filter(has_text=f"{label} · 推理成功").get_by_text(api).wait_for()
    check(not scope.get_by_text("后台 · 写日记").count(), "background receipt included in foreground rows")
    change(lambda: choose(page, "第一备用 API", "local-extra"))
    page.get_by_role("radio", name="Neon（ACP）", exact=True).click()
    state = change(page.get_by_role("button", name="切换到 ACP", exact=True).click)
    check(state["ownerBrain"]["byChannel"] == current["byChannel"], "route edit rewrote chat history")
    tail = " → 显式备用 · extra / local-extra → 会话 API · primary / deepseek-flash"
    for key, title in (("main", "主会话"), ("desktop", "桌宠私聊"), ("room", "房间语音")):
        path = state["routes"][key]
        check([step["route"] for step in path] == ["acp", "api", "api"], "missing route in preview")
        row = scope.locator(".fs-row").filter(has_text=title)
        row.get_by_text("首选 · ACP / " + path[0]["model"] + " / high" + tail, exact=True).wait_for()
    scope.get_by_text("ACP 不处理画面").wait_for()
    check(state["ownerBrain"]["calls"] == current["calls"], "preview edits changed the recorded model calls")
    scope.locator(".fs-row").filter(has_text="Web 主聊 · 推理成功").get_by_text(api).wait_for()
    change(page.get_by_role("radio", name="常规 API", exact=True).click)
    reset = change(lambda: choose(page, "第一备用 API", "直接回退会话 API"))
    check(len(reset["routes"]["main"]) == 1 and reset["ownerBrain"].get("fallbackApi") is None,
          "explicit fallback was not cleared")
    scope.get_by_text(api, exact=True).first.wait_for()
    prefs = page.locator("details").filter(has_text="查看来源或恢复继承")
    prefs.locator("summary").click()
    prefs.locator(".fs-row").filter(has_text="第一备用 API").get_by_text("恢复继承", exact=True).click()
    inherited = change(page.get_by_role("button", name="恢复继承", exact=True).last.click)
    check("fallbackApi" not in inherited["ownerPreferences"]["overrides"], "fallback override still persisted")


def verify_models(page, room):
    data = panel_api(page, "models/state")
    check(data["ok"] and not data["background"]["enabled"], "background subscription must start off")
    check(any(p["id"] == "extra" and p["models"][0]["id"] == "local-extra" for p in data["providers"]),
          "expected extra background model")
    for _ in range(2):
        result = panel_api(page, "diary/write-now", {})
        check(result["ok"] and result["entry"]["diary"] == "offline-background-answer", "incomplete diary output")
    models = panel_api(page, "models/state")
    diary = next(item for item in models["background"]["tasks"] if item["rule"]["task"] == "diary")
    check(diary["call"]["source"] == "task.diary" and diary["call"]["status"] == "success"
          and diary["call"]["route"] == "api", "background retry receipt missing")
    counts = models["usage7"]["byTask"]["diary"]
    check(counts == {"api": 4, "siwc": 0, "failed": 2}, "unexpected background retries or metering")
    select_category(page, "模型")
    page.locator("#fs-tab-chat-models").click()
    verify_routes(page, room)
    page.get_by_role("radio", name="后台功能模型", exact=True).click()
    page.get_by_text("后台任务分流", exact=True).wait_for()

    def edit(action):
        with page.expect_response(lambda r: r.url.endswith("/models/state")):
            with page.expect_response(lambda r: r.url.endswith("/models/config")) as response:
                action()
            check(response.value.json()["ok"], "rejected settings change")

    choose(page, "选择任务", "自我反思")
    page.get_by_text("继承 · Astra 系列", exact=True).wait_for()
    edit(lambda: choose(page, "订阅模型", "Sol 系列"))
    edit(lambda: choose(page, "订阅不可用时", "停止本次调用"))
    rules = panel_api(page, "models/state")["background"]["policy"]["tasks"]
    check(rules["reflection"]["model"] == "sol" and rules["reflection"]["fallback"] == "none",
          "task override was not persisted")
    edit(page.get_by_role("button", name="重置本层", exact=True).click)
    check(panel_api(page, "models/state")["background"]["policy"]["tasks"].get("reflection") is None, "task reset failed")
    choose(page, "选择功能", "导入聊天记录")
    choose(page, "选择任务", "导入图片识别")
    page.get_by_text("仅允许普通 API", exact=True).wait_for()
    check(not page.get_by_label("订阅模型", exact=True).count(), "subscription controls exposed for import")
    choose(page, "选择功能", "私聊深看视频")
    page.get_by_text("直看长片只取抽样材料", exact=True).wait_for()
    page.get_by_text("继承 · Sol 系列", exact=True).wait_for()
    if panel_api(page, "siwc/status").get("siwc", {}).get("available"):
        toggle = page.get_by_label("允许本人后台使用订阅", exact=True)
        edit(toggle.click)
        video = panel_api(page, "channels/state")["bili"]["browse"]["videoPolicy"]
        check(video["direct"] and video["watcher"], "automatic direct video and its watcher were not enabled")
        page.get_by_text("本人优先 sol · medium · 独立请求", exact=True).wait_for()
        edit(lambda: choose(page, "调用方式", "停用模型"))
        video = panel_api(page, "channels/state")["bili"]["browse"]["videoPolicy"]
        check(video["direct"] and not video["watcher"], "watcher stayed enabled after disabling its model")
        edit(page.get_by_role("button", name="重置本层", exact=True).click)
        check(panel_api(page, "channels/state")["bili"]["browse"]["videoPolicy"]["watcher"], "watcher did not reset")
        edit(toggle.click)
        check(not panel_api(page, "channels/state")["bili"]["browse"]["videoPolicy"]["direct"], "automatic video mode was not restored")


def verify_channels(page):
    checks = {row["key"]: row for row in panel_api(page, "diagnose")["items"]}
    check(checks["channels"]["ok"] and {"qq", "bili", "douyin-session"}.isdisjoint(checks),
          "disabled channels triggered login checks")
    panel = page.locator(".fs")
    select_category(page, "可选接入")
    for channel in ("qq", "bili", "douyin"):
        page.locator("#fs-tab-" + channel).click()
        panel.locator('.fs-state[data-state="idle"]').get_by_text("未启用", exact=True).wait_for()
    check(panel.get_by_role("button", name="启动", exact=True).is_disabled(), "disabled browser can start")

    # Simulate only the view of an enabled adapter. No credentials or actual
    # login requests are needed to exercise the labels, state and recovery action.
    state_url = "http://" + urlsplit(page.url).netloc + "/api/plugins/fish-soul/channels/state"

    select_category(page, "概览")
    snapshot = panel_api(page, "channels/state")
    check(not snapshot["bili"]["enabled"], "the test must not start Bili")

    def show_health(route):
        # Changing tabs aborts in-flight polls. Serve one local snapshot for all
        # these view-only checks, without racing another network fetch per tab.
        route.fulfill(json=snapshot)

    page.route(state_url, show_health)
    for health, label, tone, valid in (
            ("not_logged_in", "未登录", "idle", False), ("invalid", "授权失效", "error", False),
            ("network", "临时网络异常", "error", True), ("renew_failed", "续期失败", "warning", True),
            ("online", "正常在线", "done", True)):
        stored = health != "not_logged_in"
        snapshot["bili"].update(enabled=True, uid="42" if stored else None, loggedIn=valid, hasCredentials=stored,
                                canRenew=True, authInvalid=health == "invalid", health=health, healthLabel=label)
        select_category(page, "可选接入")
        page.locator("#fs-tab-bili").click()
        status = label if health == "not_logged_in" else "UID 42 · " + label
        panel.locator(f'.fs-state[data-state="{tone}"]').get_by_text(status, exact=True).wait_for()
        panel.get_by_role("button", name="换号" if valid else "扫码登录", exact=True).wait_for()
        select_category(page, "概览")
    page.unroute(state_url, show_health)
    check(not panel_api(page, "channels/state")["bili"]["enabled"], "Bili was started by the UI smoke test")


def verify_progress(page):
    select_category(page, "可选接入")
    page.locator("#fs-tab-qq").click()
    page.get_by_role("radio", name="互动与合批", exact=True).click()

    def edit(label, value=None):
        field = page.get_by_label(label, exact=True)
        # Mounting the pane fetches its initial state. Match only the refetch after this edit.
        field.wait_for()
        with page.expect_response(lambda r: r.url.endswith("/behavior/state")) as state:
            with page.expect_response(lambda r: r.url.endswith("/behavior/config")) as response:
                if value is None:
                    field.click()
                else:
                    field.fill(value)
                    field.blur()
            saved = response.value.json()
            check(saved["ok"], "habits change rejected")
        current = state.value.json()["config"]
        check(current == saved["config"], "persisted habits differ from the submitted changes")
        return current

    delay = edit("等待毫秒数", "3500")["slowToolAckMs"]
    check(delay == 3500, f"expected 3500 ms after editing the delay, read {delay!r}")
    check(edit("等待提示语", "稍等一下")["slowToolAckText"] == "稍等一下", "notice was not saved")
    check(not edit("工具进度")["toolProgress"], "progress toggle was not saved")
    config = edit("慢工具等待提示")
    check(not config["slowToolAck"] and not config["toolProgress"] and config["slowToolAckMs"] == 3500
          and config["slowToolAckText"] == "稍等一下", "partial edits reset progress settings")
    page.get_by_label("等待提示语", exact=True).wait_for(state="hidden")


def verify_quirks(page):
    """Run inside the fresh web instance while the companion settings are open."""
    def record(body):
        result = panel_api(page, "quirks/save", body)
        check(result.get("ok"), "could not seed a synthetic learned item")

    def edit(action, click):
        with page.expect_response(lambda r: r.url.endswith("/quirks/state")) as state:
            with page.expect_response(lambda r: r.url.endswith("/quirks/" + action)) as response:
                click()
            check(response.value.json()["ok"], "quirk change rejected")
        snapshot = state.value.json()
        check(snapshot["mounted"], "quirk plugin is not active")
        return [row for row in snapshot["rows"] if row["item"]["name"] == name]

    name = "离线反转梗"
    record({"kind": "meme", "file": "learned-memes.json", "name": name, "meaning": "本轮的反转很好笑"})
    panel = page.locator(".fs")
    select_category(page, "角色")
    panel.get_by_role("tab", name="表达与习惯", exact=True).click()
    panel.get_by_role("radio", name="词包与表达", exact=True).click()
    entry = panel.locator(".fs-quirk").filter(has_text=name)
    entry.wait_for()
    rows = edit("promote", entry.get_by_text("转为手动", exact=True).click)
    check(len(rows) == 1 and rows[0]["source"] == "manual" and rows[0]["effective"], "promotion failed")
    entry.get_by_text("编辑", exact=True).click()
    panel.get_by_label("适用场景", exact=True).fill("情节出乎意料")
    panel.get_by_label("使用限制", exact=True).fill("安慰时不用")
    panel.get_by_label("冷却轮数", exact=True).fill("5")
    rows = edit("save", panel.get_by_role("button", name="保存", exact=True).click)
    item = rows[0]["item"]
    check(item["scenes"] == ["情节出乎意料"] and item["cooldownTurns"] == 5 and item["avoid"] == "安慰时不用",
          "quirk editor lost fields")
    rows = edit("enable", entry.get_by_label("启用 " + name, exact=True).click)
    check(not rows[0]["effective"], "disabled quirk remained effective")
    entry.get_by_text("删除", exact=True).click()
    check(not edit("delete", entry.get_by_text("确认删除", exact=True).click), "deleted quirk still visible")

    # Confirm replacement only after showing both versions. Then check that
    # deleting the manual copy can leave its learned counterpart dormant.
    record({"kind": "meme", "name": name, "meaning": "主人选择的释义"})
    record({"kind": "meme", "file": "learned-memes.json", "name": name, "meaning": "备选释义"})
    panel.get_by_text("刷新", exact=True).last.click()
    learned = entry.filter(has_text="备选释义")
    entry.filter(has_text="主人选择的释义").get_by_text("生效中", exact=True).wait_for()
    choose(page, "筛选词条", "同名冲突")
    learned.get_by_text("被覆盖", exact=True).wait_for()
    learned.get_by_text("转为手动", exact=True).click()
    page.get_by_text(re.compile("手动版.*主人选择的释义.*自学版.*备选释义", re.S)).wait_for()
    rows = edit("promote", page.get_by_role("button", name="以自学版替换", exact=True).click)
    entry.wait_for(state="hidden")
    choose(page, "筛选词条", "全部")
    check(len(rows) == 1 and rows[0]["item"]["meaning"] == "备选释义", "replacement lost the learned version")
    record({"kind": "meme", "file": "learned-memes.json", "name": name, "meaning": "待复核"})
    panel.get_by_text("刷新", exact=True).last.click()
    entry.filter(has_text="待复核").get_by_text("被覆盖", exact=True).wait_for()
    # Disabling an entire pack does not disable the entries inside it. The
    # confirmation still has to cover a future activation of the learned pack.
    toggle_learned = panel.get_by_label("自学词包", exact=True)
    rows = edit("toggle", toggle_learned.click)
    dormant = next(row for row in rows if row["source"] == "learned")
    check(not dormant["active"] and dormant["item"]["enabled"], "failed to suspend the learned pack")
    manual = entry.filter(has_text="备选释义")
    manual.get_by_text("删除", exact=True).click()
    rows = edit("delete", manual.get_by_text("删除并停用自学版", exact=True).click)
    check(len(rows) == 1 and not rows[0]["item"]["enabled"], "deleted manual row activated a suppressed version")
    rows = edit("toggle", toggle_learned.click)
    check(len(rows) == 1 and not rows[0]["effective"], "reopening the pack revived a suppressed version")
    entry.filter(has_text="待复核").get_by_text("已停用", exact=True).wait_for()


def verify_pending_share(page):
    # Only the pending digest is disposable. The owner journal is checked later.
    path = "inspector/companion-pending"
    items = panel_api(page, path)["items"]
    check(len(items) == 1 and items[0]["summary"] == "临时共享小结", "owner recap missing without QQ")
    select_category(page, "记忆")
    panel = page.locator(".fs")
    panel.get_by_role("tab", name="记忆与待办", exact=True).click()
    panel.get_by_role("radio", name="共享待确认", exact=True).click()
    panel.get_by_text(items[0]["summary"], exact=True).wait_for()
    discard = panel.get_by_role("button", name="丢弃…", exact=True)
    discard.click()
    confirmation = page.get_by_text("共享小结将永久删除。主会话中的问答仍会保留。")
    confirmation.wait_for()
    # The icon in the title bar also has the accessible name "取消".
    page.get_by_role("button", name="取消", exact=True).filter(has_text="取消").click()
    confirmation.wait_for(state="hidden")
    check(panel_api(page, path)["items"] == items, "cancelled recap changed on disk")
    discard.click()
    with page.expect_response(lambda r: r.url.endswith(path) and r.request.method == "POST") as response:
        page.get_by_role("button", name="确认丢弃", exact=True).click()
    check(response.value.json()["ok"] and not panel_api(page, path)["items"], "discard did not remove recap")
    panel.get_by_text("暂时没有需要确认的共享", exact=True).wait_for()


def verify_channel_edits(page, home):
    # Show QQ controls without enabling a real adapter. Only the view's copy of the
    # enabled flag is different. Writes use the actual panel and local config file.
    def show_controls(route):
        response = route.fetch(max_redirects=0)
        data = response.json()
        check(not data["qq"]["enabled"], "the test must not start QQ")
        data["qq"]["enabled"] = True
        route.fulfill(response=response, json=data)

    state_url = "http://" + urlsplit(page.url).netloc + "/api/plugins/fish-soul/channels/state"
    page.route(state_url, show_controls)
    select_category(page, "可选接入")
    page.locator("#fs-tab-qq").click()
    page.get_by_role("radio", name="私聊接入", exact=True).click()
    page.get_by_text("进阶 · 群聊、群管理与说法", exact=True).click()

    def edit(channel, label, body, value=None):
        field = page.get_by_label(label, exact=True)
        field.wait_for()
        # Saving also refetches /channels/state. Finish that intercepted response
        # before a tab switch or unroute can abort the in-flight refresh.
        with page.expect_response(state_url) as refresh, \
                page.expect_response(lambda r: r.url.endswith("/channels/" + channel + "-config")) as response:
            if value is None:
                field.click()
            else:
                field.fill(value)
                field.blur()
        check(response.value.request.post_data_json == body, f"unexpected fields when editing {label}")
        check(response.value.json()["ok"], f"rejected channel setting {label}")
        check(refresh.value.json()["ok"], f"channel refresh failed after editing {label}")

    edit("qq", "群管理", {"groupAdmin": {"enabled": True}})
    edit("qq", "条数", {"followUpCount": 7}, "7")
    edit("qq", "SnowLuma 地址", {"wsUrl": "wss://test.invalid/ws"}, "wss://test.invalid/ws")
    page.locator("#fs-tab-bili").click()
    edit("bili", "真播留痕", {"browse": {"playback": {"enabled": True}}})
    edit("bili", "播放倍速", {"browse": {"playback": {"rate": 1.5}}}, "1.5")
    edit("bili", "自主选片", {"browse": {"pick": False}})
    page.unroute(state_url, show_controls)
    disk = json.loads((home / "state" / "fish-soul-config.json").read_text())
    check(disk["qq"] == {"groupAdmin": {"enabled": True}, "followUpCount": 7,
                          "wsUrl": "wss://test.invalid/ws", "accessToken": ""},
          "QQ edit should pair the new URL with an empty token and preserve only explicit settings")
    check(disk["bili"] == {"browse": {"playback": {"enabled": True, "rate": 1.5}, "pick": False}},
          "Bili nested fields failed to round-trip")


def verify_web_search(page, home):
    """Exercise the actual saved search/fetch contract without spending a real query."""
    select_category(page, "模型")
    page.locator("#fs-tab-conversation").click()
    page.get_by_role("radio", name="联网搜索", exact=True).click()
    form = page.locator(".fs-web")
    action = lambda name: form.locator('[data-web-action="' + name + '"]')
    limits = form.locator('[data-web-section="limits"]')
    field = lambda engine, name: limits.locator(f'[data-web-engine="{engine}"] [data-web-field="{name}"]')
    slot = lambda name: form.locator(f'[data-web-slot="{name}"]')
    extract = form.locator('[data-web-section="fetch"]')
    url = extract.locator('[data-web-field="url"]')

    def persist():
        with page.expect_response(lambda r: r.url.endswith("/models/config")) as response:
            action("save").click()
        data = response.value.json()
        check(data.get("ok") and "fixture-" not in str(data["web"]), "save failed or an API key leaked")
        return data["web"]

    def engine(web, name):
        return next(p for p in web["providers"] if p["id"] == name)

    slot("primary").wait_for()
    check("换关键词" not in form.inner_text() and "补查" not in form.inner_text(), "old follow-up control still visible")
    limits.locator("summary").click()
    check(field("parallel", "limit").input_value() == "" and field("tavily", "limit").input_value() == "2",
          "legacy quota was lost")
    action("swap").click()
    field("parallel", "limit").fill("3")
    field("tavily", "limit").fill("")
    field("parallel", "seconds").fill("26")
    check(action("save").is_disabled(), "invalid timeout accepted")
    field("parallel", "seconds").fill("6")
    web = persist()
    check((web["primary"], web["secondary"]) == ("tavily", "parallel") and
          engine(web, "parallel")["seconds"] == 6 and engine(web, "parallel")["limit"] == 3 and
          engine(web, "tavily")["limit"] is None, "order or budgets incorrect")
    with page.expect_response(lambda r: r.url.endswith("/models/state")):
        action("refresh").click()
    choose(page, "第二优先", "不回退")
    check(persist()["secondary"] == "", "second slot cannot be cleared")
    choose(page, "第二优先", "Brave Search")
    secret = slot("secondary").locator('[data-web-field="key"] input')
    secret.fill("fixture-brave-token")
    choose(page, "第二优先", "Tavily（API）")
    check(secret.input_value() == "", "a draft key followed a different provider")
    secret.fill("fixture-tavily-token")
    web = persist()
    check(engine(web, "tavily-api")["hasApiKey"] and not engine(web, "brave")["hasApiKey"], "direct account mismatch")
    slot("secondary").locator('[data-web-action="clear"]').click()
    check(not engine(persist(), "tavily-api")["hasApiKey"], "could not clear direct key")
    choose(page, "第一优先", "关闭搜索")
    choose(page, "网页读取方式", "正文提取")
    url.fill("http://127.0.0.1:8039/extract")
    web = persist()
    check(not web["primary"] and not web["secondary"] and web["fetch"]["mode"] == "extract" and
          web["fetch"]["extractAvailable"], "page reads were coupled to search")
    choose(page, "网页读取方式", "Open WebUI 代读")
    check(url.input_value() == "http://127.0.0.1:8039/" and persist()["fetch"]["mode"] == "loader",
          "Open WebUI and HTML extractor need different endpoint formats")
    choose(page, "网页读取方式", "服务代读")
    url.fill("http://reader.example/fetch")
    check(action("save").is_disabled(), "unencrypted cloud URL accepted")
    url.fill("https://reader.example/fetch")
    extract.locator('[data-web-field="key"] input').fill("fixture-reader-token")
    check(persist()["fetch"]["hasApiKey"], "missing cloud credential")
    url.fill("https://other.example/read")
    check(not persist()["fetch"]["hasApiKey"], "key was retained for another endpoint")
    choose(page, "第一优先", "Parallel（MCP）")
    choose(page, "第二优先", "SearXNG")
    previous = page.viewport_size
    page.set_viewport_size({"width": 390, "height": 844})
    check(form.evaluate("e => e.scrollWidth <= e.clientWidth + 1"), "search form overflow on mobile")
    page.set_viewport_size(previous)
    action("undo").click()
    check(not slot("primary").get_attribute("data-web-engine"), "undo did not restore disabled state")
    choose(page, "第一优先", "Parallel（MCP）")
    choose(page, "第二优先", "Tavily（MCP）")
    choose(page, "网页读取方式", "关闭")
    web = persist()
    check(engine(web, "parallel")["limit"] == 3 and not any(p["usedToday"] for p in web["providers"]),
          "switching engines changed limits or executed a search")
    choose(page, "第一优先", "Brave Search")
    choose(page, "第二优先", "Tavily（API）")
    for name in ("primary", "secondary"):
        slot(name).locator('[data-web-field="key"] input').fill("fixture-test-" + name)
    if not limits.evaluate("e => e.open"):
        limits.locator("summary").click()
    field("brave", "seconds").fill("1")
    persist()
    for fallback in (True, False):
        if not fallback:
            choose(page, "第二优先", "不回退")
            persist()
            page.get_by_role("radio", name="对话与压缩", exact=True).click()
            page.get_by_role("radio", name="联网搜索", exact=True).click()
            check(not slot("secondary").get_attribute("data-web-engine"), "disabled fallback restored on reopen")
        with page.expect_response(lambda r: r.url.endswith("/models/state")) as refreshed:
            action("test").click()
        report = form.locator('[data-web-field="result"]').inner_text()
        check("超时" in report and ("Offline sample" in report) == fallback, "test result missed actual fallback reason")
        usage = refreshed.value.json()["web"]
        check(engine(usage, "brave")["usedToday"] == (1 if fallback else 2) and
              engine(usage, "tavily-api")["usedToday"] == 1, "test consumed the wrong quota")
        check((home / "attempts").read_text() == ("AB" if fallback else "ABA"), "unexpected fallback call")
    choose(page, "第一优先", "Parallel（MCP）")
    choose(page, "第二优先", "Tavily（MCP）")
    persist()
    page.get_by_role("radio", name="对话与压缩", exact=True).click()


def verify_compaction(page):
    select_category(page, "模型")
    page.locator("#fs-tab-conversation").click()
    field = lambda name: page.get_by_label(name, exact=True)
    check(field("可读推理文本提前压缩").input_value() == "0", "reasoning text should be opt-in")
    for label, value in [("主会话上下文上限", "100000"), ("常规空闲等待", "720"), ("高压空闲等待", "8")]:
        field(label).fill(value)
    with page.expect_response(lambda r: r.url.endswith("/conversation/config")) as result:
        page.get_by_role("button", name="保存改动", exact=True).first.click()
    check(result.value.json().get("ok"), "could not save the context budget")
    page.get_by_text("常规 64000、高压 72000、发前强制 80000 token", exact=False).wait_for()
    state = panel_api(page, "conversation/state")
    check(state["values"]["idleDelayMs"] == 720000 and state["values"]["pressureDelayMs"] == 8000
          and state["values"]["contextLimit"] == 100000, "conversation thresholds did not persist")


def verify_drawing(page, port):
    """Both editors use the actual DSH controls. The local HTTP fixture counts any accidental generation."""
    select_category(page, "角色")
    page.get_by_role("tab", name="绘图设置", exact=True).click()
    draw = page.locator(".fs-draw")
    endpoint = f"http://127.0.0.1:{port}/preview-only"
    secret = "offline-demo-image-service"

    def field(name):
        return draw.get_by_label(name, exact=True)

    def click(name):
        draw.get_by_text(name, exact=True).click()

    def request(action, button):
        with page.expect_response(lambda r: r.url.endswith("/draw/" + action)) as received:
            click(button)
        response = received.value
        result = response.json()
        check(result.get("ok") and secret not in response.text(), f"draw {action} failed or echoed a credential")
        if action == "preview":
            check(secret not in response.request.post_data and "keys" not in response.request.post_data_json,
                  "credential entered draw preview")
        return result

    choose(page, "新增服务类型", "自定义 HTTP")
    click("添加服务")
    field("接口地址").fill(endpoint)
    field("请求 JSON").fill('{"input":"{{prompt}}","steps":"{{steps}}"}')
    choose(page, "认证方式", "Bearer")
    field("API 密钥").fill(secret)
    choose(page, "返回类型", "同源图片地址")
    field("同源下载也使用密钥").click()
    click("用于三个档位并关闭备用")
    choose(page, "复杂度", "高")
    choose(page, "引擎选择", "严格跟随面板")
    click("提示词")
    choose(page, "提示词模式", "简短")
    field("审美方向").fill("soft edges")
    field("提示词模板").fill("Ink {{prompt}}")
    click("预览")
    field("创意").fill("clouds")
    preview = request("preview", "预览请求")["preview"]
    check(preview["attempts"] == ["custom"] and preview["request"]["body"] == {"input": "Ink clouds", "steps": 20},
          "HTTP drawing preview dropped the template, variables or route")
    saved = request("save", "保存设置")
    check(saved["config"]["creativeGuide"]["aesthetic"] == "soft edges" and
          saved["config"]["promptMode"] == "concise" and saved["config"]["enginePolicy"] == "panel",
          "creative guide or routing policy lost")
    check(saved["keyed"] == ["custom"] and saved["config"]["providers"]["custom"]["downloadAuth"] and
          all(saved["config"][mode]["engine"] == "custom"
          for mode in ("chat", "morning", "wallpaper")), "drawing credential or mode selection lost")
    click("服务")
    request("state", "刷新")
    check(field("API 密钥").input_value() == "" and field("接口地址").input_value() == endpoint,
          "HTTP service did not load safely")
    field("模型名称").fill("cloud-model")
    click("场景")
    choose(page, "复杂度", "不发送此参数")
    click("后处理")
    choose(page, "文件格式", "WebP")
    field("压缩质量").fill("85")
    field("移除图片元数据").click()
    edited = request("save", "保存设置")["config"]
    check(edited["providers"]["custom"]["model"] == "cloud-model" and edited["chat"]["complexity"] is None and
          edited["postprocess"]["format"] == "webp" and edited["postprocess"]["quality"] == 85 and
          edited["postprocess"]["stripMetadata"], "editing the saved drawing recipe lost settings")
    page.reload(wait_until="domcontentloaded")
    page.get_by_role("button", name="伙伴", exact=True).first.click()
    select_category(page, "角色")
    page.get_by_role("tab", name="绘图设置", exact=True).click()
    check(field("模型名称").input_value() == "cloud-model" and field("API 密钥").input_value() == "",
          "edited drawing service failed to survive a full page reload safely")
    page.set_viewport_size({"width": 390, "height": 844})
    choose(page, "新增服务类型", "ComfyUI")
    click("添加服务")
    field("服务基址").fill(endpoint)
    graph = {"3": {"class_type": "KSampler", "inputs": {"positive": ["6", 0], "seed": 42}},
             "6": {"class_type": "CLIPTextEncode", "inputs": {"text": "draft"}}}
    field("导入工作流").set_input_files({"name": "fixture.json", "mimeType": "application/json",
                                       "buffer": json.dumps(graph).encode()})
    field("绑定正向提示词").wait_for()
    click("用于三个档位并关闭备用")
    click("预览")
    field("创意").fill("hills")
    preview = request("preview", "预览请求")["preview"]
    check(preview["attempts"] == ["comfy"] and preview["request"]["body"]["prompt"]["6"]["inputs"]["text"] == "Ink hills",
          "ComfyUI workflow bindings did not reach the preview")
    request("save", "保存设置")
    click("服务")
    state = request("state", "刷新")
    check(state["config"]["providers"]["comfy"]["workflow"] == graph and state["keyed"] == ["custom"],
          "workflow or previous credential lost after reload")


def verify_album(page, home):
    """Create two solid swatches in the disposable instance, never a user photo or art asset."""
    store = home / "state/fish-soul"
    generated = store / "workspace/_generated"
    generated.mkdir(parents=True, exist_ok=True)
    swatches = {}
    for day, color in [("01", "coral"), ("02", "skyblue")]:
        original = b64decode(page.evaluate("""color => {
          const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          return canvas.toDataURL().split(',')[1];
        }""", color))
        name = f"sample-chat-202501{day}-120000-abcd.png"
        (generated / name).write_bytes(original)
        swatches[day] = (generated / name, original)
    row = {"relPath": "_generated/" + name, "ts": "2025-01-02T12:00:00", "status": "sent", "engine": "custom",
           "scene": "daily", "outfit": "blue coat", "caption": "winter", "prompt": "blue sky"}
    (store / "draw-history.jsonl").write_text(json.dumps(row) + "\n")
    page.get_by_role("tab", name="私人相册", exact=True).click()
    album = page.locator(".fs-album")

    def click(name):
        album.get_by_text(name, exact=True).click()

    album.get_by_text("已显示 2 / 2 张").wait_for()
    click("按日期、场景、引擎或服装筛选")
    album.get_by_label("开始日期").fill("2025-01-02")
    album.get_by_label("服装", exact=True).fill("coat")
    album.get_by_label("引擎", exact=True).select_option("custom")
    album.get_by_label("场景", exact=True).select_option("daily")
    click("应用筛选")
    album.get_by_text("已显示 1 / 1 张").wait_for()
    thumb = album.locator(".fs-album-open img")
    thumb.scroll_into_view_if_needed()
    check(thumb.evaluate("async img => {await img.decode(); return img.naturalWidth > 0}"), "invalid thumbnail")
    album.locator(".fs-album-open").click()
    dialog = album.get_by_role("dialog", name="照片详情")
    for text in ("winter", "blue sky", "blue coat"):
        dialog.get_by_text(text, exact=True).wait_for()
    with page.expect_download() as download:
        click("下载原图")
    check(download.value.path().read_bytes() == original, "album download differs from the original")
    dialog.get_by_label("评价范围").select_option("scene")
    dialog.get_by_label("评价内容").fill("soft light")
    click("保存评价")
    dialog.get_by_text("已保存", exact=True).wait_for()
    click("撤销评价")
    dialog.get_by_text("已撤销评价", exact=True).wait_for()
    click("收藏")
    dialog.get_by_text("取消收藏", exact=True).wait_for()
    click("关闭")
    click("清空筛选")
    album.get_by_text("已显示 2 / 2 张").wait_for()
    click("收藏 1")
    album.get_by_text("已显示 1 / 1 张").wait_for()
    page.set_viewport_size({"width": 1280, "height": 900})
    click("房间相框 · 未开启")
    album.get_by_label("轮播间隔秒数").fill("42")
    click("开启收藏轮播")
    album.get_by_text("房间相框 · 每 42 秒切换").wait_for()
    if not album.get_by_text("关闭轮播", exact=True).is_visible():
        click("房间相框 · 每 42 秒切换")
    index = store / "album-frame/index.json"
    manifest = json.loads(index.read_text())
    check(manifest["enabled"] and len(manifest["images"]) == 1 and (index.parent / manifest["images"][0]).is_file(),
          "album frame missing the favorite")
    click("关闭轮播")
    album.get_by_text("房间相框 · 未开启").wait_for()
    check(not json.loads(index.read_text())["images"] and not (index.parent / manifest["images"][0]).exists(),
          "album frame kept a photo after being disabled")

    # A legacy photo without a linked chat must never delete an unrelated turn.
    target, blue = swatches["02"]
    neighbor, coral = swatches["01"]
    history = store / "draw-history.jsonl"
    album.locator(".fs-album-open").click()
    dialog.get_by_text("winter", exact=True).wait_for()
    old_url = dialog.locator("img").get_attribute("src")
    click("删除照片")
    linked = dialog.get_by_role("checkbox", name="同时清理本机会话中关联的消息和预览")
    check(not linked.is_checked(), "conversation cleanup should require an explicit choice")
    linked.check()
    click("取消删除")
    dialog.get_by_text("删除照片", exact=True).wait_for()
    check(target.read_bytes() == blue and json.loads(history.read_text()) == row, "cancel changed the photo or ledger")
    click("删除照片")
    check(not linked.is_checked(), "a cancelled conversation cleanup selection was reused")
    linked.check()
    with page.expect_response(lambda r: r.url.endswith("/album/delete") and r.request.method == "POST") as response:
        click("确认永久删除")
    result = response.value.json()
    check(result.get("ok") and result.get("linked") is False and result.get("messages") == 0,
          "album deletion unexpectedly matched a session")
    album.get_by_text("未找到可核验的本机会话关联").wait_for()
    album.get_by_text("暂无符合条件的收藏", exact=True).wait_for()
    check(not target.exists() and not history.read_text().strip(), "deleted photo or its history entry survived")
    check(page.evaluate("async src => (await fetch(src, {cache:'no-store'})).status", old_url) == 404,
          "the old image URL still served the deleted photo")
    click("全部照片")
    album.get_by_text("已显示 1 / 1 张", exact=True).wait_for()
    thumb.scroll_into_view_if_needed()
    check(neighbor.read_bytes() == coral and thumb.evaluate("async img => {await img.decode(); return img.naturalWidth > 0}"),
          "deleting one photo changed its neighbor or broke its thumbnail")
    album.locator(".fs-album-open").click()
    with page.expect_download() as download:
        click("下载原图")
    check(download.value.path().read_bytes() == coral, "the remaining card points to the wrong original")
    click("关闭")
    click("本机会话 · 绘图回传")
    album.get_by_text("暂无可清理的绘图回传", exact=True).wait_for()


def run_ui(url, chromium, home, bridge_port, models=False, demo=False, *, drawing_port=None):
    stage = "starting Chromium"
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=chromium, headless=True,
                env={"HOME": str(home), "PATH": os.environ["PATH"]},
                args=["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
            context = browser.new_context(locale="zh-CN", service_workers="block")
            origin = "http://" + urlsplit(url).netloc
            context.route("**/*", lambda r: r.continue_() if r.request.url.startswith(origin + "/") else r.abort())
            # Chromium reports offline in a loopback-only network namespace.
            # DSH checks this hint before opening a workspace. The local origin
            # is reachable and the request filter above still blocks other hosts.
            context.add_init_script("""
                if (!navigator.onLine) Object.defineProperty(navigator, 'onLine', {value: true});
            """)
            page = context.new_page()
            page.set_default_timeout(15000)
            stage = "opening the authenticated Web page"
            page.goto(url, wait_until="domcontentloaded")
            page.get_by_text("继续", exact=True).click()

            def exchange(text, reply):
                editor = page.locator('[contenteditable="true"]')
                editor.click()
                editor.press_sequentially(text, delay=15)
                editor.press("Enter")
                page.get_by_text(reply, exact=True).last.wait_for()

            stage = "creating the first conversation"
            if demo:
                exchange("你好", "你好！这是本地演示，等回复结束后可以绑定主会话。")
            else:
                exchange("web-create-session-1325", "offline-seed-answer")
            if models:
                stage = "checking onboarding before binding"
                verify_guide(page, False)
            stage = "binding the Web owner"
            page.on("dialog", lambda d: d.accept() if d.type == "confirm" and "Web 主人" in d.message else d.dismiss())
            with page.expect_response(lambda r: r.url.endswith("/sessions/bind-owner")) as response:
                page.get_by_text("绑定主会话", exact=True).click()
            binding = response.value.json()
            check(binding.get("ok") and binding.get("sessionId"), "owner binding rejected")
            page.get_by_text("已绑定主会话", exact=True).wait_for()
            anchor = panel_api(page, "sessions/owner-anchor")
            check(anchor.get("sessionId") == binding["sessionId"] and
                  anchor.get("channelId") == anchor.get("targetChannel") == "owner:master", "incorrect Web owner anchor")
            stage = "receiving the owner reply"
            if demo:
                exchange("暗号是什么", "这段对话里还没有暗号")
                exchange("本次暗号是蓝莓气泡", "收到暗号")
                exchange("暗号是什么", "历史中有蓝莓气泡")
                browser.close()
                return
            exchange(QUESTION, ANSWER)
            room_id = None
            if bridge_port:
                stage = "checking the optional plugins and room bridge"
                room_id = verify_addons(page, home, bridge_port)
            if models:
                stage = "checking onboarding with a Web-only owner"
                verify_guide(page, True)
                stage = "filtering synthetic incident and delivery history"
                verify_notices(page)
                print("Web onboarding and system notification filters passed.")
                stage = "checking chat routes, background task editor and local Messages adapter"
                verify_models(page, bool(bridge_port))
                stage = "checking disabled channels and Bili login statuses"
                verify_channels(page)
                print("Actual API history, three-step chat route preview, disabled channels and simulated Bili states passed.")
                stage = "saving QQ tool progress in the habits panel"
                verify_progress(page)
                print("QQ tool progress, waiting text and delay saved and read back in the habits panel.")
                stage = "editing and promoting a learned expression"
                verify_quirks(page)
                print("Quirk editing, promotion, disabling and deletion passed.")
                stage = "checking desktop recap retention and cancel"
                verify_pending_share(page)
                print("Desktop recap confirmation and cancel passed.")
                stage = "checking partial QQ and Bili settings"
                verify_channel_edits(page, home)
                print("QQ and Bili forms submitted just the edited fields, verified in the instance settings file.")
                if bridge_port:
                    stage = "checking search order, owner options and daily budgets"
                    verify_web_search(page, home)
                    print("Search, Fetch and simulated timeout passed. Attempts before/after clearing fallback: AB / A.")
            if drawing_port:
                if not models:
                    page.get_by_role("button", name="伙伴", exact=True).first.click()
                stage = "verifying the three owner context thresholds and timers"
                verify_compaction(page)
                print("Owner context budget, pressure estimates and saved idle timers passed.")
                stage = "verifying HTTP and ComfyUI drawing settings"
                verify_drawing(page, drawing_port)
                stage = "verifying album filters, downloads, favorites, room frame and deletion"
                verify_album(page, home)
                print("Drawing settings and private album passed on desktop and narrow layouts. Unlinked swatch deletion passed.")
            browser.close()
            return binding["sessionId"], room_id
    except BrowserError as error:
        # Playwright errors can contain the complete authenticated URL. Keep
        # only the stage and the innermost line of this test for diagnosis.
        frame = error.__traceback__
        while frame.tb_next and frame.tb_next.tb_frame.f_code.co_filename == __file__:
            frame = frame.tb_next
        raise SystemExit(f"Web smoke failed while {stage} (line {frame.tb_lineno})") from None


def verify_journal(home, session, room_id):
    path = home / "state/fish-soul/soul.db"
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        row = db.execute("SELECT channel, channel_id, workspace_path, id FROM chat_session "
                         "WHERE session_id=? AND status='active'", (session,)).fetchone()
        check(row and row[:2] == ("hub", "owner:master") and Path(row[2]).resolve().is_relative_to(home),
              "expected a Web owner session in the temporary workspace")
        turns = db.execute("SELECT owner_id, channel_id, self, text, source_id FROM owner_stream ORDER BY seq").fetchall()
        expected = [("user:master", "owner:master", 0, QUESTION), ("user:master", "owner:master", 1, ANSWER)]
        if room_id:
            expected.extend([("user:master", "room:master", 0, ROOM_QUESTION),
                             ("user:master", "room:master", 1, ROOM_ANSWER)])
        check([r[:4] for r in turns] == expected, "owner journal contains missing or duplicate turns")
        if room_id:
            check([r[4] for r in turns[2:]] == [f"room:{room_id}:u", f"room:{room_id}:a"],
                  "room receipt does not match the journal")
        source = turns[0][4]
        check(source.startswith(f"web-v2:{row[3]}:{session}:") and source.endswith(":u") and turns[1][4] == source[:-1] + "a",
              "owner journal entries must refer to the same Web turn")


def verify_upgrade(home, model, old, node, chromium):
    # An installed source checkout, never an instance or existing home. Exercise
    # init twice and let real DSH persist, convert and reopen the conversation.
    check((old / "node_modules/@deepseek-ai/dsh/package.json").is_file(), "install the earlier checkout first")
    with temporary_web(home, node, model.server_port, True, checkout=old) as (url, _):
        session, _ = run_ui(url, chromium, home, None)
    verify_journal(home, session, None)
    check(len(model.owner_calls) == 2 and model.sensor_read, "old owner tool continuation failed")
    keys = [home / "state" / name for name in ("room-voice.token", "desktop-pet.token")]
    original = [key.read_bytes() for key in keys]
    with temporary_web(home, node, model.server_port, True) as (_, bridge_port):
        check(original == [key.read_bytes() for key in keys], "bridge credentials changed during upgrade")
        # No Web view has been opened since the restart. The room must find
        # the original binding on disk and resume it without a second login.
        room_id = verify_bridge(home, bridge_port)
    check(len(model.room_calls) == 1 and model.room_saw_web, "room lost the earlier Web exchange")
    tools = model.room_calls[0]
    check({"remember", "room_sensors", "recall", "schedule_create", "save_quirk"} <= tools
          and tools.isdisjoint({"bash", "write", "edit"}), "incorrect resumed owner tools")
    verify_journal(home, session, room_id)
    # The same cold-copy inspector used for recovery must understand the
    # converted on-disk log, not only the live agent's projection.
    snapshot = subprocess.run([node, "scripts/check-snapshot.mjs", "--from", str(home / "state"), "--strict"],
                              cwd=ROOT, env={"PATH": os.environ["PATH"], "HOME": str(home / "offline")},
                              text=True, capture_output=True, timeout=30)
    report = json.loads(snapshot.stdout)
    check(snapshot.returncode == 0 and report["sessions"]["active"] == 1 and not report["gaps"],
          "upgraded snapshot failed strict verification: " + str(report.get("errors")) + str(report.get("gaps")))
    print("Old Web session resumed on the first room turn. History, binding, tools, tokens and idempotent receipt passed.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", default="node")
    parser.add_argument("--upgrade-from", type=Path, help="test a cold upgrade using an earlier installed source checkout")
    parser.add_argument("--demo", action="store_true", help="test the disposable Web demo instead of a configured instance")
    parser.add_argument("--chromium", default=which("chromium") or which("google-chrome"))
    parser.add_argument("--addons", action="store_true", help="also verify desktop, room, sensor, SIWC, drawing and private album")
    parser.add_argument("--models", action="store_true",
                        help="also verify onboarding, notices, channels, quirks, model routes and API token budgets")
    args = parser.parse_args()
    node = which(args.node)
    check(node, "Node 24 required")
    if args.demo:
        if args.addons or args.models or args.upgrade_from:
            parser.error("--demo uses a separate instance and cannot run with --addons, --models or --upgrade-from")
        with tempfile.TemporaryDirectory(prefix="web-trial-") as folder:
            home = Path(folder).resolve()
            unused = home / "must-not-touch"
            env = dict(PATH=os.environ["PATH"], HOME=folder, TMPDIR=folder, DSH_HOME=str(unused),
                       DSH_BIN=str(unused), ZHAOYUE_CONFIG=str(unused), ZHAOYUE_API_BASE_URL="http://127.0.0.1:1")
            with launched_web(home, [node, "scripts/demo.mjs"], env) as url:
                run_ui(url, args.chromium, home, None, demo=True)
            check(not unused.exists() and not list(home.glob("zhaoyue-demo-*")), "demo left instance data behind")
            print("Disposable demo passed. Verified binding, conversation history, isolation and cleanup.")
        return
    with tempfile.TemporaryDirectory(prefix="zhaoyue-web-") as folder, ThreadingHTTPServer(("127.0.0.1", 0), Completions) as model:
        home = Path(folder).resolve()
        model.drawing_calls = 0
        model.background_caps = []
        model.unbound_calls = []
        model.owner_calls = []
        model.room_calls = []
        model.room_saw_web = False
        model.sensor_read = False
        model.owner_tools = []
        thread = Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            if args.upgrade_from:
                check(not args.models and not args.addons, "run the cold upgrade separately from the fresh installation")
                return verify_upgrade(home, model, args.upgrade_from.resolve(), str(Path(node).resolve()), args.chromium)
            with temporary_web(home, str(Path(node).resolve()), model.server_port, args.addons, args.models) as (url, bridge_port):
                session, room_id = run_ui(url, args.chromium, home, bridge_port, args.models,
                                          drawing_port=model.server_port if args.addons else None)
            check(model.drawing_calls == 0, "drawing preview dispatched a generation request")
            check(len(model.unbound_calls) == 1 and model.unbound_calls[0].isdisjoint(
                {"fish_search", "send_elsewhere", "room_sensors", "save_quirk", "remember", "recall", "forget",
                 "chat_search", "browse_history", "work_memory", "update_longterm_setting", "read_inbox_doc"}),
                "unexpected owner tools before binding")
            check(len(model.owner_calls) == (2 if args.addons else 1), "unexpected number of owner API requests")
            check(model.sensor_read == args.addons, "unexpected sensor tool result")
            tools = model.owner_calls[0]
            check({"remember", "recall", "work_memory", "save_quirk", "send_elsewhere"} <= tools and
                  not tools.intersection({"bash", "write", "edit"}), "unexpected owner tool set")
            check({model_id for model_id, _ in model.owner_tools} == {"deepseek-flash"}, "owner model changed")
            check(len({wire for _, wire in model.owner_tools}) == 1, "owner tool definitions or order changed across calls")
            check(("room_sensors" in tools) == args.addons, "sensor tool exposure did not match the selected plugins")
            if args.addons:
                check(model.room_calls == [tools] and model.room_saw_web, "missing Web history, changed room tools or duplicate call")
                if args.models:
                    check("web_search" in tools and tools.isdisjoint({"fish_search", "web_search_more", "web_fetch"}),
                          "incorrect search tools on the first bound turn")
            if args.models:
                caps = model.background_caps
                check(len(caps) == 4 and caps[:2] == [1500, 8000] and caps[2] == caps[3] and caps[2] > 8000,
                      "unexpected Messages request limits")
                print("Background model settings and Messages API passed. Output limits", caps)
            verify_journal(home, session, room_id)
            print(f"Web smoke passed. Bound owner:master, received the reply with {len(tools)} tools and verified the journal.")
            if args.addons:
                print("Desktop and room authentication, room dialogue and replay, sensor tool, video policy and disconnected SIWC passed.")
        finally:
            model.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
