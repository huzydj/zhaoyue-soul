"""Room performance preferences and caption replay on renderer reconnect."""

from http.client import HTTPConnection
from io import StringIO
import json
import os
import queue
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import MagicMock, patch

import run
from run import AvatarServer, valid_command

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1] / "voice"), *sys.path]):
    from avatar_feedback import RoomAvatar


@contextmanager
def renderer(url_file):
    with AvatarServer(("127.0.0.1", 0)) as server, patch.object(
            server, "get_request", wraps=server.get_request) as accepts:
        events = queue.Queue()
        server.subscribe(events)
        worker = threading.Thread(target=server.serve_forever, args=(.02,), daemon=True)
        worker.start()
        url_file.write_text(server.origin)
        try:
            yield events, accepts
        finally:
            server.shutdown()
            worker.join(1)


def collect_until(events, action, value):
    deadline = time.monotonic() + 3
    received = []
    while time.monotonic() < deadline:
        item = json.loads(events.get(timeout=max(.01, deadline - time.monotonic())))
        received.append(item)
        if item == {"action": action, "value": value}:
            return received
    raise AssertionError("renderer did not receive the current snapshot")


def subscribe(server):
    events = queue.Queue(maxsize=16)
    server.subscribe(events)
    return {item["action"]: item["value"]
            for item in (json.loads(events.get_nowait()) for _ in range(events.qsize()))}


class PresentationTest(unittest.TestCase):
    def test_external_profile_accepts_only_presentation_controls(self):
        with tempfile.TemporaryDirectory() as temp:
            cfg = Path(temp) / "instance.json"
            cfg.write_text("{}")
            self.assertIsNone(run.load_profile(run.RoomConfig({"ZHAOYUE_CONFIG": str(cfg)})))
            cfg.write_text(json.dumps({"room": {"display": {"avatarProfile": "face.json"}}}))
            settings = run.RoomConfig({"ZHAOYUE_CONFIG": str(cfg)})
            path = Path(temp) / "face.json"
            valid = {"version": 1, "phases": {"listening": {"Detail": .15}},
                     "moods": {"happy": {"Detail": -.3}}, "tail": ["Tail"], "idleBreath": False,
                     "mouthMax": .75, "speechNod": .3, "maskSize": 512,
                     "accents": {"listening": {"duration": 1, "tracks": {"Detail": [0, .5, 0]}}}}
            path.write_text(json.dumps(valid), encoding="utf-8-sig")
            self.assertEqual(run.load_profile(settings), valid)
            path.write_text(json.dumps({**valid, "desktop": {"zoom": 1.65, "y": -.03}}))
            self.assertEqual(run.load_profile(settings), valid)
            shared = {**valid, "maskSize": 2048, "mouthMax": 0,
                      "moods": {"happy": {"Detail": -10, "Ignore": 10.5}},
                      "phases": {"idle": {"Detail": 10, "Ignore": -11}}}
            path.write_text(json.dumps(shared))
            self.assertEqual(run.load_profile(settings), {**shared, "moods": {"happy": {"Detail": -10}},
                                                          "phases": {"idle": {"Detail": 10}}})
            for changes in ({"version": True}, {"secret": "private"}, {"moods": {"unknown": {}}},
                            {"desktop": {"data": "private"}}, {"desktop": {"zoom": 0}},
                            {"accents": {"happy": {"duration": 7, "tracks": {"X": [0, 1]}}}},
                            {"accents": {"listening": {"duration": 2, "tracks": {"X": [0, "x"]}}}},
                            {"accents": {"idle": {"duration": 1, "tracks": {"X": [0, 1]}}}},
                            {"accents": {"warm": {"duration": 2, "tracks": {"X": [1]}}}},
                            {"accents": {"warm": {"duration": 2, "tracks": {"X": [0, 1]}, "key": "ignored"}}},
                            {"phases": {"listening": {"Detail": True}}}, {"moods": {"happy": {"Eye": float("nan")}}},
                            {"mouthMax": 2}, {"idleBreath": 1}, {"maskSize": 4096}, {"speechNod": -1},
                            {"tail": ["Tail", "Tail"]}, {"tail": ["../asset"]}):
                path.write_text(json.dumps({**valid, **changes}))
                with self.subTest(changes=changes), self.assertRaises(ValueError):
                    run.load_profile(settings)

    def test_exporter_with_bom_and_optional_references(self):
        with tempfile.TemporaryDirectory() as temp:
            model = Path(temp) / "Scene.model3.json"
            refs = {"Moc": "face.moc3", "Textures": ["face.png"], "Expressions": None, "Pose": "",
                    "Physics": "  ", "UserData": None, "Motions": {"Idle": None, "Tap": []}}
            original = json.dumps({"FileReferences": refs}).encode("utf-8-sig")
            model.write_bytes(original)
            normalized = run.read_model(model)
            expected = {"Moc": "face.moc3", "Textures": ["face.png"], "Motions": {"Tap": []}}
            self.assertEqual(normalized["FileReferences"], expected)
            self.assertEqual(model.read_bytes(), original)
            for invalid in ({"Motions": []}, {"Motions": {"Tap": 1}}, {"Expressions": "bad"}):
                model.write_text(json.dumps({"FileReferences": {**refs, **invalid}}))
                with self.subTest(references=invalid), self.assertRaises(ValueError):
                    run.read_model(model)

    def test_optional_power_sources_are_local_and_opt_in(self):
        import metrics
        with patch.object(metrics.subprocess, "check_output", return_value="ups.status: OL") as call:
            self.assertIsNone(metrics.ups_metrics(None))
            self.assertIsNone(metrics.ups_metrics("other@remote"))
            call.assert_not_called()
            self.assertEqual(metrics.ups_metrics("lab")["status"], "OL")
            self.assertEqual(call.call_args.args[0], ["upsc", "lab@localhost"])
        with tempfile.TemporaryDirectory() as directory:
            snapshot = Path(directory) / "watts"
            snapshot.write_text("100 37.5")
            self.assertEqual(metrics.package_power({}, {}, 1, 101, snapshot), 37.5)
            self.assertIsNone(metrics.package_power({}, {}, 1, 106, snapshot))

    def test_hdmi_selects_active_output_without_changing_layout(self):
        layout = ("DP-1 connected primary 1920x1080+0+0\nHDMI-1 disconnected\n"
                  "HDMI-2 connected 1920x1080+1920+0 (normal)\n")
        self.assertEqual(run.hdmi_position(layout), "1920,0")
        self.assertEqual(run.hdmi_position("HDMI-A-0 connected primary 1920x1080+0+0"), "0,0")
        with self.assertRaises(ValueError):
            run.hdmi_position("HDMI-1 connected (normal)")

    def test_external_manifest_with_private_siblings(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            cfg = folder / "private.json"
            cfg.write_text(json.dumps({"room": {"display": {
                "modelPath": "model/Avatar.model3.json", "cubismCore": "core.js",
                "cubismAdapter": "runtime/cubism4.min.js", "backgroundPath": "bg.webp"
            }}}))
            settings = run.RoomConfig({"ZHAOYUE_CONFIG": str(cfg)})
            path = run.model_file(settings, {})
            self.assertEqual(path, folder / "model/Avatar.model3.json")
            path.parent.mkdir()
            refs = {"Moc": "Avatar.moc3", "Textures": ["textures/1.webp"],
                    "Motions": {"Idle": [{"File": "idle.motion3.json"}]}}
            assets = run.public_assets(settings, path, refs)
            self.assertEqual(assets["/vendor/core.js"], folder / "core.js")
            self.assertEqual(assets["/vendor/cubism.js"], folder / "runtime/cubism4.min.js")
            self.assertEqual(assets["/room.webp"], folder / "bg.webp")
            self.assertEqual(assets["/model/textures/1.webp"], path.parent / "textures/1.webp")
            self.assertIn("/model/idle.motion3.json", assets)
            self.assertNotIn("/model/private.json", assets)
            self.assertNotIn("/run.py", assets)
            (path.parent / "link.webp").symlink_to(cfg)
            for bad in ("../outside.png", "private.json", "link.webp", "https://example.test/face.png"):
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    run.public_assets(settings, path, {"Textures": [bad]})

    def test_missing_local_scripts_exit_before_display_startup(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(run, "ROOT", Path(temp)):
            cfg = Path(temp) / "config.json"
            cfg.write_text("{}")
            settings = run.RoomConfig({"ZHAOYUE_CONFIG": str(cfg)})
            model = Path(temp) / "Avatar.model3.json"
            model.write_text("{}")
            assets = run.public_assets(settings, model, {})
            self.assertEqual(assets["/vendor/core.js"], Path(temp) / "vendor/core.js")
            self.assertEqual(assets["/vendor/cubism.js"], Path(temp) / "vendor/cubism.js")
            (Path(temp) / "vendor").mkdir()
            assets["/vendor/cubism.js"].touch()
            with (patch.object(run, "ASSETS", assets), patch.object(run, "MODEL_FILE", model.name),
                  patch.object(sys, "argv", ["run.py"]), patch.object(sys, "stderr", StringIO()) as stderr,
                  patch.object(run, "AvatarServer") as server, self.assertRaises(SystemExit) as stopped):
                run.main()
            self.assertEqual(stopped.exception.code, 2)
            server.assert_not_called()
            self.assertIn("room.display.cubismCore", stderr.getvalue())
            self.assertIn("room.display.cubismAdapter", stderr.getvalue())
            self.assertIn("display/model/README.md", stderr.getvalue())

    def test_renderer_only_exposes_public_settings_and_listed_assets(self):
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            model = directory / "Name With Spaces.model3.json"
            model.write_text('{"FileReferences":{"Pose":null,"Motions":{"Idle":null}}}', encoding="utf-8-sig")
            (directory / "secret.json").write_text('{"key":"private"}')
            adapter = directory / "cubism4.min.js"
            adapter.write_bytes(b"// adapter fixture")
            display = {"assistantName": "Fixture", "workstationLabel": "Lab", "modelPath": str(model),
                       "cubismAdapter": str(adapter)}
            cfg = directory / "config.json"
            cfg.write_text(json.dumps({"room": {"display": display}}))
            assets = run.public_assets(run.RoomConfig({"ZHAOYUE_CONFIG": str(cfg)}), model, {})
            profile = {"version": 1, "moods": {"warm": {"Detail": .25}}}
            url = directory / "url"
            with (patch.object(run, "DISPLAY", display), patch.object(run, "MODEL_FILE", model.name),
                  patch.object(run, "MODEL", run.read_model(model)),
                  patch.object(run, "AVATAR_PROFILE", profile),
                  patch.object(run, "ASSETS", assets), renderer(url)):
                def get(path):
                    connection = HTTPConnection(url.read_text().removeprefix("http://"), timeout=3)
                    try:
                        connection.request("GET", path)
                        response = connection.getresponse()
                        return response.status, response.read()
                    finally:
                        connection.close()

                status, raw = get("/controls")
                self.assertEqual(status, 200)
                presentation = json.loads(raw)
                self.assertEqual(presentation["model"], model.name)
                self.assertEqual(presentation["assistantName"], "Fixture")
                self.assertEqual(presentation["workstationLabel"], "Lab")
                self.assertEqual(presentation["avatarProfile"], profile)
                self.assertNotIn(temp, raw.decode())
                status, raw = get("/model/Name%20With%20Spaces.model3.json?v=1")
                self.assertEqual(status, 200)
                self.assertEqual(json.loads(raw.decode()), {"FileReferences": {"Motions": {}}})
                self.assertEqual(get("/vendor/cubism.js"), (200, b"// adapter fixture"))
                for private in ("/cubism4.min.js", "/run.py", "/model/secret.json", "/model/", "/%2E%2E/config.json"):
                    self.assertEqual(get(private)[0], 404)

    def test_display_publishes_its_origin_for_voice(self):
        with tempfile.TemporaryDirectory() as temp:
            runtime = Path(temp) / "zhaoyue-lite"
            url = runtime / "url"
            with run.publish_url("http://127.0.0.1:22000", runtime):
                self.assertEqual(url.read_text().strip(), "http://127.0.0.1:22000")
                self.assertEqual(url.stat().st_mode & 0o777, 0o600)
            self.assertFalse(url.exists())

    def test_mouth_rate_connection_reuse_rebind_and_stop(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, XDG_RUNTIME_DIR=directory):
            path = Path(directory) / "zhaoyue-lite/url"
            path.parent.mkdir()
            with renderer(path) as (events, accepts):
                avatar = RoomAvatar()
                self.addCleanup(avatar.close)
                collect_until(events, "mouth", None)
                avatar.set_caption("assistant", "测试")
                avatar.speaking(True)
                collect_until(events, "mouth", 0.)
                started = time.monotonic()
                for index in range(1, 31):
                    avatar.set_mouth(index / 100)
                    time.sleep(.005)
                received = collect_until(events, "mouth", .30)
                elapsed = time.monotonic() - started
                self.assertLessEqual(sum(e["action"] == "mouth" for e in received), 1 + int(elapsed * 25))
                self.assertEqual(accepts.call_count, 1)
                with renderer(path) as (other, other_accepts):
                    avatar.set_mouth(.55)
                    frames = collect_until(other, "mouth", .55)
                    self.assertTrue(any(e["action"] == "dialogue" and e["value"]["text"] == "测试" for e in frames))
                    avatar.close()
                    self.assertFalse(avatar.worker.is_alive())
                    self.assertIsNone(avatar.connection)
                    self.assertEqual(other_accepts.call_count, 1)
                    collect_until(other, "mouth", None)

    def test_browser_exit_does_not_take_down_receiver(self):
        browser = MagicMock()
        browser.wait.return_value = 1
        browser.poll.return_value = 1
        with patch("run.subprocess.Popen", side_effect=[browser, browser, KeyboardInterrupt]) as spawn, \
                patch("run.time.sleep") as pause, self.assertRaises(KeyboardInterrupt):
            run.supervise_browser(["dummy"])
        self.assertEqual(spawn.call_count, 3)
        self.assertEqual([call.args[0] for call in pause.call_args_list], [1, 2])

    def test_only_preferences_survive_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "presentation.json"
            with AvatarServer(("127.0.0.1", 0), path) as server:
                server.send_command("preset", "lively")
                server.send_command("subtitles", False)
                reply = {"phase": "speaking", "speaker": "assistant", "text": "听到了。", "mood": "shy"}
                server.send_command("dialogue", reply)
                server.send_command("mouth", .42)
                events = subscribe(server)
                self.assertEqual(events["dialogue"], reply)
                self.assertEqual(events["mouth"], .42)
                with patch("run.time.monotonic", return_value=server.dialogue_until + 1):
                    self.assertNotIn("dialogue", subscribe(server))
            preferences = {"preset": "lively", "subtitles": False}
            self.assertEqual(json.loads(path.read_text()), preferences)
            with AvatarServer(("127.0.0.1", 0), path) as restarted:
                self.assertEqual(subscribe(restarted), preferences)

    def test_valid_dialogue(self):
        value = {"phase": "thinking", "speaker": "user", "text": "你好"}
        self.assertTrue(valid_command({"action": "dialogue", "value": value}))
        for mood in ("warm", "happy", "focused", "shy", "playful", "surprised", "sleepy", "angry", "sad"):
            self.assertTrue(valid_command({"action": "dialogue", "value": {**value, "speaker": "assistant",
                                                                           "mood": mood}}))
        retry = {"phase": "retry", "speaker": None, "text": ""}
        self.assertTrue(valid_command({"action": "dialogue", "value": retry}))
        for changes in ({"speaker": None}, {"mood": "shy"}, {"phase": "unknown"}, {"text": "字"*501}):
            self.assertFalse(valid_command({"action": "dialogue", "value": {**value, **changes}}))
        self.assertFalse(valid_command({"action": "subtitles", "value": "false"}))


if __name__ == "__main__":
    unittest.main()
