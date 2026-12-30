"""No SDK or installed artwork is required to check the PNG display contract."""

import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest

import run
from sprite_manifest import read_sprite


class SpriteTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.path = self.folder / "sample.sprite.json"
        self.sample = {"version": 1, "idle": "idle.png", "talk": "说话 2.png", "moods": {"happy": {"talk": "笑.png"}}}
        for name in ["idle.png", "说话 2.png", "笑.png", "private.png"]:
            self.header(name)
        self.manifest()

    def header(self, name, w=800, h=800):
        # The Python server checks only the header. Actual decoding is done in the browser.
        (self.folder / name).write_bytes(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR" + struct.pack(">II", w, h) + b"\0" * 9)

    def manifest(self, **extra):
        self.path.write_text(json.dumps({**self.sample, **extra}), encoding="utf-8")

    def settings(self, **extra):
        cfg = self.folder / "config.json"
        display = {"modelPath": self.path.name, "cubismCore": "missing.js", "avatarProfile": "missing.json", **extra}
        cfg.write_text(json.dumps({"room": {"display": display}}), encoding="utf-8")
        return run.RoomConfig({"ZHAOYUE_CONFIG": str(cfg)})

    def test_png_allowlist_and_frame_only(self):
        settings = self.settings()
        self.assertEqual(run.renderer_for(settings, self.path), "sprite")
        assets = run.public_assets(settings, self.path, {})
        self.assertEqual({n for n in assets if n.startswith("/model/")},
                         {"/model/idle.png", "/model/说话 2.png", "/model/笑.png"})
        self.assertIn("/sprite.js", assets)
        self.assertNotIn("/vendor/core.js", assets)
        self.assertNotIn("/vendor/pixi.js", assets)
        settings = self.settings(frameOnly=True)
        self.path.unlink()
        self.assertEqual(run.renderer_for(settings, self.path), "frame")
        assets = run.public_assets(settings, self.path, {})
        self.assertIn("/frame.js", assets)
        self.assertFalse(any(n.startswith(("/model/", "/vendor/")) for n in assets))
        self.assertRaises(ValueError, run.renderer_for, self.settings(frameOnly="false"), self.path)

    def test_doctor_accepts_both_without_cubism_or_profile(self):
        for frame_only in (False, True):
            if frame_only:
                self.path.unlink()
            self.settings(frameOnly=frame_only)
            (self.folder / "controls.json").write_text("malformed")
            subprocess.run([sys.executable, "-B", str(run.ROOT.parent / "check.py"), "display"],
                           check=True, env=dict(os.environ, ZHAOYUE_CONFIG=str(self.folder / "config.json"),
                                                ZHAOYUE_DISPLAY_MODEL=""))

    def test_invalid_manifest_and_png(self):
        for bad in [{"version": True}, {"moods": {"unknown": {}}}, {"moods": {"happy": {"pose": "idle.png"}}},
                    {"blink": ".secret.png"}, {"extra": True}, {"idle": "../private.png"}, {"idle": "C:\\idle.png"},
                    {"idle": "https://example.invalid/a.png"}, {"idle": "NUL.png"}, {"idle": 0}, {"idle": "1.json"}]:
            with self.subTest(bad=bad):
                self.manifest(**bad)
                self.assertRaises(ValueError, read_sprite, self.path)
        self.manifest()
        for w in [0, 805, 4097]:
            self.header("笑.png", w)
            self.assertRaises(ValueError, read_sprite, self.path)
        (self.folder / "笑.png").write_bytes(b"not png" * 50)
        self.assertRaises(ValueError, read_sprite, self.path)

    def test_filenames_work_on_both_shared_filesystems(self):
        self.header("IDLE.png")
        self.manifest(blink="IDLE.png")
        self.assertRaises(ValueError, read_sprite, self.path)
        self.manifest(idle="图" * 84 + ".png")
        self.assertRaises(ValueError, read_sprite, self.path)
        valid = "图" * 83 + ".png"
        self.header(valid)
        self.manifest(idle=valid)
        self.assertIn("/model/" + valid, read_sprite(self.path)[1])

    def test_excessive_total_or_linked_resource(self):
        for name in ("idle.png", "说话 2.png", "笑.png", "blink.png"):
            self.header(name, 4096, 4096)
        self.manifest(blink="blink.png")
        self.assertRaises(ValueError, read_sprite, self.path)
        self.manifest()
        self.assertEqual(len(read_sprite(self.path)[1]), 3)
        png = self.folder / "笑.png"
        png.unlink()
        try:
            png.symlink_to(self.folder / "idle.png")
        except OSError:
            self.skipTest("symlinks unavailable")
        self.assertRaises(ValueError, read_sprite, self.path)


if __name__ == "__main__":
    unittest.main()
