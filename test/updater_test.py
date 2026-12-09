import contextlib
import hashlib
import importlib.machinery
import importlib.util
import io
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import MagicMock, patch


loader = importlib.machinery.SourceFileLoader("updater", str(Path(__file__).resolve().parents[1] / "scripts/rakazo-orch"))
spec = importlib.util.spec_from_loader(loader.name, loader)
updater = importlib.util.module_from_spec(spec)
loader.exec_module(updater)


class UpdaterTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.state = Path(temporary.name).resolve()
        self.old, self.new = MagicMock(), MagicMock()
        for release, name in [(self.old, "v0.2.0"), (self.new, "v0.3.0")]:
            release.state = self.state
            release.release = self.state / "releases" / name
            release.release.mkdir(parents=True)
        updater.select_current(self.state, self.old.release)
        self.old.maintenance.return_value = {"enabled": True, "busy": 0}
        self.journal = {"phase": "drain", "backup": "paired-copy"}
        self.file = self.state / "operation.json"
        updater.write_json(self.file, self.journal)

    def test_ambiguous_work_keeps_old_release_and_callback_listener(self):
        self.old.maintenance.return_value = {"enabled": True, "busy": 1, "uncertain": 1}
        with self.assertRaisesRegex(ValueError, "reconcile"):
            updater.rollout(self.old, self.new, self.journal, 0)
        self.assertEqual(updater.read_json(self.file)["phase"], "drain")
        self.old.compose.assert_not_called()
        self.new.healthy.assert_not_called()
        self.assertEqual((self.state / "current").resolve(), self.old.release)

    def test_failed_health_resumes_without_overwriting_good_backup(self):
        self.new.healthy.side_effect = [subprocess.CalledProcessError(1, "health"), None]
        with self.assertRaises(subprocess.CalledProcessError):
            updater.rollout(self.old, self.new, self.journal, 0)
        self.assertEqual(updater.read_json(self.file)["phase"], "activate")
        self.assertEqual((self.state / "current").resolve(), self.old.release)
        self.new.maintenance.assert_not_called()
        updater.rollout(self.old, self.new, updater.read_json(self.file), 0)
        self.old.backup.assert_called_once()
        self.assertFalse(self.file.exists())
        self.assertEqual((self.state / "current").resolve(), self.new.release)
        self.new.maintenance.assert_called_once_with("off")

    def test_failed_resume_does_not_restart_live_workers_on_retry(self):
        self.new.maintenance.side_effect = [ValueError("interrupted after switching release"), {}]
        with self.assertRaisesRegex(ValueError, "interrupted"):
            updater.rollout(self.old, self.new, self.journal, 0)
        self.assertEqual(updater.read_json(self.file)["phase"], "resume")
        updater.rollout(self.old, self.new, updater.read_json(self.file), 0)
        self.new.healthy.assert_called_once()
        self.assertFalse(self.file.exists())

    def test_project_add_prints_pairing_instructions_without_touching_running_services(self):
        self.file.unlink()
        updater.write_json(self.state / "installation.json", {
            "proxy": "host", "initialVersion": self.old.release.name, "owner": "test-owner",
        })
        command = ["rakazo-orch", "--state", str(self.state), "project", "add"]
        deployed_launcher = str(self.old.release / "scripts/rakazo-orch")
        with patch.object(updater.sys, "argv", command), patch.object(updater, "__file__", deployed_launcher), \
                patch.object(updater, "claim_installation"), patch.object(updater.Deployment, "configure") as configure, \
                patch.object(updater.Deployment, "compose", side_effect=AssertionError("unexpected container change")), \
                contextlib.redirect_stdout(io.StringIO()) as guidance:
            updater.main()
        configure.assert_called_once_with("--check")
        self.assertIn("Cloud environment in ChatGPT", guidance.getvalue())
        self.assertIn("Rakazo owner bot", guidance.getvalue())
        self.assertFalse(self.file.exists())

    def test_release_rejects_corruption_and_escaping_paths(self):
        tag = "v9.0.0"
        filename = f"rakazo-orch-{tag}.tar.gz"
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w:gz") as tar:
            tar.addfile(tarfile.TarInfo("../escape"))
        data = archive.getvalue()
        for digest, error in [("0" * 64, "checksum mismatch"), (hashlib.sha256(data).hexdigest(), "Invalid entry")]:
            sums = f"{digest}  {filename}\n".encode()
            with patch.object(updater, "urlopen", side_effect=[io.BytesIO(sums), io.BytesIO(data)]):
                with self.assertRaisesRegex(ValueError, error):
                    updater.fetch_release(self.state, tag)
            self.assertFalse((self.state / "releases" / tag).exists())


if __name__ == "__main__":
    unittest.main()
