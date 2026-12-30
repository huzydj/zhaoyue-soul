"""No real accounts, database or keys are used."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import recovery as r


ROOT = Path(__file__).resolve().parents[1]


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        mask = os.umask(0o077)
        self.addCleanup(os.umask, mask)
        tmp = tempfile.TemporaryDirectory(prefix="test-recovery-")
        self.addCleanup(tmp.cleanup)
        self.base = root = Path(tmp.name)
        self.app = app = root / "app"
        self.state = app / "state"
        for folder in (root / "vault", root / "source", self.state / "fish-soul"):
            folder.mkdir(parents=True)
        for path in ("source/package.json", "source/package-lock.json", "app/instance.json"):
            (root / path).write_text("{}")
        paths = dict(source="../source", spool="../vault", recipients="../recipient", identity="../key")
        self.config = app / "backup.json"
        r.save(self.config, paths)
        self.opts = r.load_settings(self.config)
        self.db = self.state / "fish-soul/soul.db"
        self.db.write_bytes(b"sample")

    def test_inventory_rejects_links_keeps_workspace_and_excludes_trials(self):
        trial = self.state / "capture-trial"
        trial.mkdir()
        (trial / "active.json").write_text("private")
        src = self.state / "fish-soul/workspace"
        src.mkdir()
        (src / "file").write_text("important")
        os.link(src / "file", src / "alias")
        names = r.inventory(self.opts)
        self.assertFalse(any("trial" in k for k in names))
        self.assertIn("instance/state/fish-soul/workspace/alias", names)
        (src / "link").symlink_to(self.config)
        with self.assertRaises(r.BackupError):
            r.inventory(self.opts)

    def test_refuses_nested_vault_and_identity(self):
        settings = json.loads(self.config.read_text())
        for key in ("identity", "spool"):
            self.config.write_text(json.dumps({**settings, key: "./unsafe"}))
            with self.assertRaises(r.BackupError):
                r.load_settings(self.config)

    def test_live_recapture_and_no_partial_success(self):
        original = r.copy_checked
        def change(src, dest, sig):
            record = original(src, dest, sig)
            if src == self.db and src.read_bytes() == b"sample":
                src.write_bytes(b"updated")
            return record
        with patch.object(r, "copy_checked", side_effect=change):
            _, records = r.capture(self.opts, self.base / "stage")
        self.assertEqual(records["instance/state/fish-soul/soul.db"]["sha256"], r.file_hash(self.db))
        with patch.object(r, "inventory", side_effect=FileNotFoundError):
            with self.assertRaises(r.BackupError):
                r.capture(self.opts, self.base / "other")

    def test_unsafe_paths(self):
        for name in ("/root/x", "../x", ".", "", "a/../../d", "a//x", "./foo"):
            self.assertFalse(r.safe(name))

    @unittest.skipUnless(all(shutil.which(tool) for tool in ("age", "age-keygen", "zstd")),
                         "age and zstd are optional backup utilities")
    def test_encrypted_round_trip_quarantine_health_no_overwrite_and_damage(self):
        key = self.opts["identity"]
        subprocess.run(["age-keygen", "-o", key], check=True, capture_output=True)
        self.opts["recipients"].write_bytes(subprocess.check_output(["age-keygen", "-y", key]))
        self.db.unlink()
        subprocess.run(["node", "--input-type=module", "-e",
                        'import { openDatabase } from "./packages/soul-core/lib/db.js"; openDatabase().close()'],
                       env={"PATH": os.environ["PATH"], "HOME": str(self.base), "DSH_HOME": str(self.state)},
                       cwd=ROOT, check=True, capture_output=True)
        (self.state / "fish-soul/persona.json").write_text('{"data":{"name":"test"}}')
        pending = self.state / "fish-soul/restore-pending.json"
        pending.write_text("{}")
        label, manual = r.backup(self.opts, False)
        self.assertTrue(manual["quarantine"])
        self.assertTrue(pending.exists())
        pending.unlink()
        daily, meta = r.backup(self.opts, True)
        self.assertEqual(r.health(self.opts), (daily, meta))
        self.assertEqual(r.backup(self.opts, True), (daily, meta))
        spool = self.opts["spool"]
        receipt = r.receipt(spool / daily)
        receipt.write_text(json.dumps({**meta, "gaps": 1}))
        with self.assertRaisesRegex(r.BackupError, "gaps"):
            r.health(self.opts)
        receipt.write_text(json.dumps(meta))
        dest = self.base / "restored"
        r.restore(spool / label, dest, key, manual["sha256"], check=True)
        self.assertTrue((dest / "external/quarantine/restore-pending.json").is_file())
        self.assertFalse((dest / r.PENDING).exists())
        self.assertTrue((dest / "OFFLINE.json").exists())
        for d in (dest / "instance", dest / "instance/state"):
            self.assertTrue((d / ".zhaoyue-offline").is_file())
        with self.assertRaisesRegex(r.BackupError, "offline"):
            r.inventory({**self.opts, "instance": dest / "instance"})
        with self.assertRaises(FileExistsError):
            r.restore(spool / label, dest, key)
        with self.assertRaises(r.BackupError):
            r.restore(spool / label, self.base / "other", key, "0" * 64)
        archive = spool / daily
        archive.write_bytes(archive.read_bytes()[:-4])
        with self.assertRaises(r.BackupError):
            r.health(self.opts)
        with self.assertRaises(Exception):
            r.restore(archive, self.base / "damaged", key)
        self.assertFalse((self.base / "damaged").exists())


if __name__ == "__main__":
    unittest.main()
