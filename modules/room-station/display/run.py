"""Serve the avatar locally and forward commands from other local programs."""

import argparse
import json
import logging
import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from contextlib import contextmanager
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path
from urllib.parse import unquote, urlsplit
from metrics import HostMetrics
from workstation_metrics import WorkstationMetrics, workstation_listener

ROOT = Path(__file__).resolve().parent


sys.path.insert(0, str(ROOT.parent))
from room_config import RoomConfig
from avatar_moods import MOOD_HINTS
from avatar_profile import load_profile
from sprite_manifest import read_sprite
from album_frame import serve_album_frame

SETTINGS = RoomConfig(os.environ)
DISPLAY = SETTINGS.display
CUBISM_SCRIPTS = {"/vendor/core.js": "cubismCore", "/vendor/cubism.js": "cubismAdapter"}


def model_file(settings, env):
    configured = env.get("ZHAOYUE_DISPLAY_MODEL", "").strip()
    if configured:
        return ROOT / "model" / Path(configured).expanduser()
    if settings.display.get("modelPath"):
        return settings.path(settings.display["modelPath"])
    return next(iter(sorted((ROOT / "model").glob("*.model3.json"))), ROOT / "model/model.model3.json")


def read_model(path):
    """Remove blank optional fields left by some Cubism exporters, in memory only."""
    if not path.is_file() or not path.stat().st_size:
        return {}
    model = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(model, dict) or not isinstance(model.get("FileReferences", {}), dict):
        raise ValueError("Expected a Cubism model with FileReferences")
    refs = model.get("FileReferences", {})

    def blank(value):
        return value is None or isinstance(value, str) and not value.strip()

    for key in ("Physics", "Pose", "UserData", "DisplayInfo", "Expressions", "Motions"):
        if blank(refs.get(key)):
            refs.pop(key, None)
    groups = refs.get("Motions", {})
    if not isinstance(groups, dict):
        raise ValueError("Expected a dictionary of Cubism motion groups")
    for key in list(groups):
        if blank(groups[key]):
            del groups[key]
    for clips in [refs.get("Expressions", []), *groups.values()]:
        if not isinstance(clips, list) or not all(isinstance(clip, dict) and clip.get("File") for clip in clips):
            raise ValueError("Expected lists of Cubism expression or motion files")
    return model


def renderer_for(settings, model):
    frame_only = settings.display.get("frameOnly", False)
    if type(frame_only) is not bool:
        raise ValueError("room.display.frameOnly must be a boolean")
    if frame_only:
        return "frame"
    return "sprite" if model.name.lower().endswith(".sprite.json") else "cubism"


def public_assets(settings, model, references, sprite_assets=None):
    """Expose only the selected renderer and its referenced assets."""
    files = {"/" + name: ROOT / name for name in (
        "index.html", "room.css", "avatar.js", "dashboard.js", "dialogue.js", "performance.js",
        "frame.js", "frame.css",
    )}
    files["/"] = files["/index.html"]
    files["/room.webp"] = settings.path(settings.display.get("backgroundPath"), ROOT / "room.webp")
    kind = renderer_for(settings, model)
    if kind == "frame":
        return files
    if kind == "sprite":
        files["/sprite.js"] = ROOT / "sprite.js"
        files.update(sprite_assets if sprite_assets is not None else read_sprite(model)[1])
        return files
    files["/vendor/pixi.js"] = ROOT / "vendor/pixi.js"
    for url, setting in CUBISM_SCRIPTS.items():
        files[url] = settings.path(settings.display.get(setting), ROOT / url.lstrip("/"))
    if not model.name.endswith(".model3.json"):
        raise ValueError("room.display.modelPath must name a .model3.json or .sprite.json file")
    files["/model/" + model.name] = model
    directory = model.parent.resolve()
    refs = [references.get(key) for key in ("Moc", "Physics", "Pose", "UserData", "DisplayInfo")]
    refs.extend(references.get("Textures", []))
    for entries in [references.get("Expressions", []), *references.get("Motions", {}).values()]:
        for entry in entries:
            refs.extend([entry.get("File"), entry.get("Sound")])
    for name in filter(None, refs):
        relative = Path(name)
        path = (directory / relative).resolve()
        if (relative.is_absolute() or ".." in relative.parts or not path.is_relative_to(directory)
                or ":" in name or "\\" in name or not name.lower().endswith((
                    ".moc3", ".png", ".webp", ".jpg", ".jpeg", ".mp3", ".wav",
                    ".motion3.json", ".exp3.json", ".physics3.json", ".pose3.json",
                    ".userdata3.json", ".cdi3.json"))):
            raise ValueError("Unexpected file reference in the Live2D model")
        files["/model/" + relative.as_posix()] = path
    return files


_model_path = model_file(SETTINGS, os.environ)
RENDERER = renderer_for(SETTINGS, _model_path)
MODEL_FILE = _model_path.name if RENDERER == "cubism" else ""
SPRITE, _sprite_assets = read_sprite(_model_path) if RENDERER == "sprite" else (None, {})
MODEL = read_model(_model_path) if RENDERER == "cubism" else {}
REFERENCES = MODEL.get("FileReferences", {})
EXPRESSIONS = {expression["Name"] for expression in REFERENCES.get("Expressions", []) if "Name" in expression}
MOTIONS = set(REFERENCES.get("Motions", {}).keys()) - {"Idle"}
ASSETS = public_assets(SETTINGS, _model_path, REFERENCES, _sprite_assets)
_controls_path = _model_path.parent / "controls.json"
_controls = json.loads(_controls_path.read_text(encoding="utf-8")) if RENDERER == "cubism" and _controls_path.is_file() else {}
CONTROLS = {key: _controls.get(key, []) for key in ("parameters", "parts")}
CONTROL_RANGES = {kind: {entry["id"]: (entry["min"], entry["max"]) for entry in entries}
                  for kind, entries in CONTROLS.items()}
PRESETS = ("natural", "lively", "calm")
DEFAULT_PRESENTATION = {"preset": DISPLAY.get("defaultPreset", "natural"), "subtitles": DISPLAY.get("subtitles", True)}
if DEFAULT_PRESENTATION["preset"] not in PRESETS or not isinstance(DEFAULT_PRESENTATION["subtitles"], bool):
    raise ValueError("Invalid room.display.defaultPreset or room.display.subtitles")
MOODS = tuple(MOOD_HINTS)
AVATAR_PROFILE = load_profile(SETTINGS) if RENDERER == "cubism" else None
DIALOGUE_TTL = 15


def valid_dialogue(value):
    if not isinstance(value, dict) or not {"phase", "speaker", "text"} <= value.keys():
        return False
    speaker, text = value["speaker"], value["text"]
    return (value.keys() <= {"phase", "speaker", "text", "mood"}
            and value["phase"] in ("idle", "listening", "retry", "thinking", "speaking")
            and speaker in (None, "user", "assistant")
            and isinstance(text, str) and len(text) <= 500
            and (speaker is None) == (not text.strip())
            and ("mood" not in value or (speaker == "assistant" and value["mood"] in MOODS)))


def valid_overrides(value, ranges):
    if value is None:
        return True
    if not isinstance(value, dict):
        return False
    return all(key in ranges and (item is None or
               (type(item) in (int, float) and ranges[key][0] <= item <= ranges[key][1]))
               for key, item in value.items())


def valid_command(command):
    if not isinstance(command, dict):
        return False
    action, value = command.get("action"), command.get("value")
    if action == "preset":
        return value in PRESETS
    if action == "subtitles":
        return type(value) is bool
    if action == "dialogue":
        return valid_dialogue(value)
    if action == "expression":
        return value is None or (isinstance(value, str) and value in EXPRESSIONS)
    if action == "motion":
        return isinstance(value, str) and value in MOTIONS
    if action == "view":
        return value in ("half", "full")
    if action == "state":
        return value in ("idle", "listening", "thinking")
    if isinstance(action, str) and action in CONTROL_RANGES:
        return valid_overrides(value, CONTROL_RANGES[action])
    if action in ("mouth", "tail"):
        return value is None or (type(value) in (int, float) and 0 <= value <= 1)
    if action == "stopSpeech":
        return value is None
    if action == "speak" and isinstance(value, str) and value.strip():
        url = urlsplit(value)
        return not url.scheme or (url.scheme in ("http", "https") and bool(url.netloc))
    return False


class AvatarServer(ThreadingHTTPServer):
    def __init__(self, address, preferences_file=None):
        super().__init__(address, AvatarRequest)
        self.host = f"127.0.0.1:{self.server_port}"
        self.origin = f"http://{self.host}"
        self.clients = set()
        self.clients_lock = threading.Lock()
        self.metrics = HostMetrics(rapl_snapshot=SETTINGS.path(DISPLAY.get("raplSnapshot")),
                                   ups_device=DISPLAY.get("upsDevice"),
                                   ups_bridge=SETTINGS.path(DISPLAY.get("upsBridgeFile")))
        self.workstation = WorkstationMetrics()
        self.preferences_file = preferences_file
        self.presentation = DEFAULT_PRESENTATION.copy()
        self.dialogue = None
        self.dialogue_until = 0
        self.room_mouth = None
        if preferences_file:
            try:
                saved = json.loads(preferences_file.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                saved = {}
            if isinstance(saved, dict):
                for action in self.presentation:
                    if valid_command({"action": action, "value": saved.get(action)}):
                        self.presentation[action] = saved[action]

    def save_preference(self, action, value):
        if self.presentation[action] == value:
            return
        updated = {**self.presentation, action: value}
        if self.preferences_file:
            path = self.preferences_file
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            temp = tempfile.NamedTemporaryFile(mode="w", dir=path.parent, encoding="utf-8",
                                              delete=False)
            try:
                with temp:
                    temp.write(json.dumps(updated) + "\n")
                os.replace(temp.name, path)
            finally:
                Path(temp.name).unlink(missing_ok=True)
        self.presentation = updated

    def expire_dialogue(self):
        if self.dialogue is not None and time.monotonic() >= self.dialogue_until:
            self.dialogue = None
            self.room_mouth = None

    def subscribe(self, client):
        with self.clients_lock:
            self.expire_dialogue()
            for action, value in self.presentation.items():
                client.put_nowait(self.encode(action, value))
            if self.dialogue is not None:
                client.put_nowait(self.encode("dialogue", self.dialogue))
                if self.room_mouth is not None:
                    client.put_nowait(self.encode("mouth", self.room_mouth))
            self.clients.add(client)

    @staticmethod
    def encode(action, value):
        return json.dumps({"action": action, "value": value}).encode()

    def send_command(self, action, value):
        command = self.encode(action, value)
        with self.clients_lock:
            self.expire_dialogue()
            if action in self.presentation:
                self.save_preference(action, value)
            elif action == "dialogue":
                self.dialogue = value if value["phase"] != "idle" else None
                self.dialogue_until = time.monotonic() + DIALOGUE_TTL
                if value["phase"] != "speaking":
                    self.room_mouth = None
            elif action == "mouth" and self.dialogue and self.dialogue["phase"] == "speaking":
                self.room_mouth = value
            for client in self.clients.copy():
                try:
                    client.put_nowait(command)
                except queue.Full:
                    # A lagging renderer reconnects to a fresh snapshot.
                    self.clients.remove(client)
                    try:
                        client.get_nowait()
                    except queue.Empty:
                        pass
                    client.put_nowait(None)
            return len(self.clients)


class AvatarRequest(SimpleHTTPRequestHandler):
    disable_nagle_algorithm = True

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def translate_path(self, path):
        resource = ASSETS.get(unquote(urlsplit(path).path))
        if resource and RENDERER == "sprite" and resource.is_symlink():
            return ""
        return str(resource) if resource and resource.is_file() else ""

    def local_host(self):
        return self.headers.get("Host") == self.server.host

    def send_head(self):
        # Serve the same normalized snapshot that determines the asset list.
        if unquote(urlsplit(self.path).path) == "/model/" + MODEL_FILE and self.translate_path(self.path):
            data = json.dumps(MODEL).encode()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            return BytesIO(data)
        return super().send_head()

    def do_HEAD(self):
        if self.local_host():
            super().do_HEAD()
        else:
            self.send_error(HTTPStatus.FORBIDDEN)

    def do_GET(self):
        if not self.local_host():
            self.send_error(HTTPStatus.FORBIDDEN)
        elif self.path.startswith("/album-frame"):
            serve_album_frame(self, SETTINGS.state_dir)
        elif self.path == "/events":
            self.stream_events()
        elif self.path in ("/metrics", "/controls"):
            data = {**self.server.metrics.snapshot(), "workstation": self.server.workstation.snapshot()} if self.path == "/metrics" else {
                **CONTROLS, "model": MODEL_FILE, "expressions": sorted(EXPRESSIONS), "motions": sorted(MOTIONS),
                "avatarProfile": AVATAR_PROFILE, "renderer": RENDERER, "sprite": SPRITE,
                "hasBackground": RENDERER != "frame" and ASSETS["/room.webp"].is_file(),
                "presets": PRESETS, "presentation": self.server.presentation,
                "assistantName": DISPLAY.get("assistantName", "Companion"),
                "workstationLabel": DISPLAY.get("workstationLabel", "Workstation"),
            }
            response = json.dumps(data).encode()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)
        else:
            super().do_GET()

    def stream_events(self):
        client = queue.Queue(maxsize=16)
        self.server.subscribe(client)
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(b": connected\n\n")
            while True:
                try:
                    message = client.get(timeout=15)
                except queue.Empty:
                    with self.server.clients_lock:
                        self.server.expire_dialogue()
                    self.wfile.write(b": keepalive\n\n")
                else:
                    if message is None:
                        return
                    self.wfile.write(b"data: " + message + b"\n\n")
        except OSError:
            pass
        finally:
            with self.server.clients_lock:
                self.server.clients.discard(client)

    def do_POST(self):
        if not self.local_host() or self.headers.get("Origin") not in (None, self.server.origin):
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        if self.path != "/command":
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_error(HTTPStatus.UNSUPPORTED_MEDIA_TYPE)
            return
        try:
            if "Transfer-Encoding" in self.headers or len(self.headers.get_all("Content-Length", [])) != 1:
                raise ValueError
            size = int(self.headers["Content-Length"])
            if not 0 < size <= 65536:
                raise ValueError
            self.connection.settimeout(6)
            body = self.rfile.read(size)
            if len(body) != size:
                raise ValueError
            command = json.loads(body)
            if not valid_command(command):
                raise ValueError
        except (ValueError, OSError):
            self.send_error(HTTPStatus.BAD_REQUEST, "Invalid avatar command")
            return
        action = command["action"]
        try:
            clients = self.server.send_command(action, command.get("value"))
        except OSError:
            self.send_error(HTTPStatus.INTERNAL_SERVER_ERROR, "Could not save presentation preferences")
            return
        response = json.dumps({"renderers": clients}).encode()
        status = HTTPStatus.ACCEPTED if clients else HTTPStatus.SERVICE_UNAVAILABLE
        if not clients and action in DEFAULT_PRESENTATION:
            status = HTTPStatus.OK
        # Opt in only for explicitly persistent command requests. SSE and static
        # files keep their own response framing and close semantics.
        if self.request_version == "HTTP/1.1" and self.headers.get("Connection", "").lower() == "keep-alive":
            self.protocol_version = "HTTP/1.1"
            self.close_connection = False
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)
        self.protocol_version = "HTTP/1.0"


def supervise_browser(command):
    delay = 1
    while True:
        started = time.monotonic()
        browser = None
        try:
            browser = subprocess.Popen(command)
            code = browser.wait()
            logging.warning("Chromium exited (%d), restarting renderer", code)
        except OSError as error:
            logging.warning("Chromium launch failed (%s), retrying renderer", type(error).__name__)
        finally:
            if browser is not None and browser.poll() is None:
                browser.terminate()
        if time.monotonic() - started >= 60:
            delay = 1
        time.sleep(delay)
        delay = min(delay * 2, 30)


@contextmanager
def publish_url(origin, runtime):
    if not runtime:
        yield
        return
    runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
    url_file = runtime / "url"
    with tempfile.NamedTemporaryFile("w", dir=runtime, encoding="ascii", delete=False) as pending:
        pending.write(origin + "\n")
    os.replace(pending.name, url_file)
    try:
        yield
    finally:
        if url_file.exists() and url_file.read_text(encoding="ascii").strip() == origin:
            url_file.unlink(missing_ok=True)


def hdmi_position(outputs):
    """Use an already active output. Never change the desktop layout."""
    for line in outputs.splitlines():
        match = re.match(r"^HDMI-\S+ connected (?:primary )?\d+x\d+\+(\d+)\+(\d+)", line)
        if match:
            return ",".join(match.groups())
    raise ValueError("No active HDMI output in this X session")


def missing_display_settings():
    if RENDERER != "cubism":
        return []
    required = {"/model/" + MODEL_FILE: "modelPath", **CUBISM_SCRIPTS}
    return [f"room.display.{setting}" for url, setting in required.items()
            if not ASSETS[url].is_file() or not ASSETS[url].stat().st_size]


def main():
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=DISPLAY.get("port", 0), help="Use 0 to choose a free port")
    launch = parser.add_mutually_exclusive_group()
    launch.add_argument("--no-open", action="store_true", help="Print the URL without opening a browser")
    launch.add_argument("--kiosk", nargs=2, metavar=("POSITION", "RUNTIME_DIR"), help="Start the local Chromium kiosk")
    args = parser.parse_args()
    if type(args.port) is not int or not 0 <= args.port <= 65535:
        parser.error("Invalid display port")
    missing = missing_display_settings()
    if missing:
        parser.error("Missing or empty display assets: " + ", ".join(missing)
                     + ". See modules/room-station/display/model/README.md")
    xdg = os.environ.get("XDG_RUNTIME_DIR")
    runtime = Path(args.kiosk[1]) if args.kiosk else (SETTINGS.runtime_dir or (Path(xdg) / "zhaoyue-lite" if xdg else None))
    config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    prefs = (SETTINGS.runtime_dir or config / "zhaoyue-lite") / "presentation.json" if args.kiosk else None
    if args.kiosk and args.kiosk[0] == "auto-hdmi":
        outputs = subprocess.check_output(["xrandr", "--current"], text=True, timeout=5)
        args.kiosk[0] = hdmi_position(outputs)
    with (AvatarServer(("127.0.0.1", args.port), prefs) as server,
          workstation_listener(server.workstation, args.kiosk and RENDERER != "frame"),
          publish_url(server.origin, runtime)):
        url = f"{server.origin}/?control"
        if args.kiosk:
            url += "&kiosk"
        print(url, flush=True)
        try:
            if args.kiosk:
                position = args.kiosk[0]
                command = [
                    "chromium", "--ozone-platform=x11", "--disable-background-networking",
                    "--use-gl=angle", "--use-angle=vulkan", "--ignore-gpu-blocklist",
                    "--disable-frame-rate-limit",
                    "--disable-sync", "--disable-extensions", "--no-first-run", "--noerrdialogs",
                    "--disable-features=Translate,TranslateUI", "--lang=zh-CN",
                    "--password-store=basic", "--autoplay-policy=no-user-gesture-required",
                    f"--user-data-dir={runtime / 'chromium'}", "--kiosk",
                    f"--window-position={position}", "--window-size=1920,1080", url,
                ]
                threading.Thread(target=server.serve_forever, daemon=True).start()
                try:
                    supervise_browser(command)
                finally:
                    server.shutdown()
            else:
                if not args.no_open:
                    threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
                server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
