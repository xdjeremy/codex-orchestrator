import contextlib
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("project_setup", Path(__file__).resolve().parents[1] / "deploy/project_setup.py")
wizard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wizard)


class ProjectSetupTest(unittest.TestCase):
    def setUp(self):
        # Hosted CI runners can use a host UID outside the supported VPS deployment.
        if sys.platform.startswith("linux") and os.geteuid() not in (0, 1000):
            access = patch.object(wizard, "check_runtime_access")
            access.start()
            self.addCleanup(access.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name) / "state"
        self.state.mkdir(mode=0o700)
        self.key = Path(directory.name) / "app.pem"
        subprocess.run(["openssl", "genrsa", "-out", str(self.key), "2048"], check=True, stderr=subprocess.DEVNULL)
        self.webhook = "demo-signing-secret-from-rakazo"

    def register(self, slug="trial"):
        answers = [slug, "test/disposable", "", "env-id", "", "1234", "5678",
                   "https://rakazo.example/api/v1/bots/lead-1/webhook", str(self.key)]
        output = io.StringIO()
        with patch("builtins.input", side_effect=answers), patch.object(wizard.getpass, "getpass", return_value=self.webhook), contextlib.redirect_stdout(output):
            wizard.setup(self.state)
        return output.getvalue()

    def test_rerun_and_second_project_preserve_identity_and_credentials(self):
        output = self.register()
        files = wizard.secret_paths(self.state, "trial")
        originals = {path: path.read_bytes() for path in files.values()}
        env = self.state / ".env"
        originals[env] = env.read_bytes()
        self.assertNotIn(files["lead-token"].read_text().strip(), output)
        self.assertNotIn(self.webhook, output)
        with patch("builtins.input", side_effect=["trial"]):
            wizard.setup(self.state)
        self.register("second")
        self.assertEqual(["trial", "second"], [p["id"] for p in wizard.load_projects(self.state)])
        for path, value in originals.items():
            self.assertEqual(value, path.read_bytes())
        self.assertNotEqual(files["lead-token"].read_bytes(), wizard.secret_paths(self.state, "second")["lead-token"].read_bytes())
        self.assertEqual(0, env.stat().st_mode & 0o077)
        self.assertEqual(0, files["worker-key"].stat().st_mode & 0o007)

    def test_interruption_between_credential_writes_resumes_the_same_registration(self):
        original_write = wizard.write_file

        def interrupted(path, value, **kwargs):
            if path.name == "github.pem":
                raise OSError("interrupted")
            original_write(path, value, **kwargs)

        with patch.object(wizard, "write_file", side_effect=interrupted), self.assertRaisesRegex(OSError, "interrupted"):
            self.register()
        self.assertFalse((self.state / "config/projects.json").exists())
        saved = (self.state / "secrets/api/trial/lead-token").read_text()
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")):
            wizard.setup(self.state)
            wizard.setup(self.state, check=True)
        self.assertEqual(saved, (self.state / "secrets/api/trial/lead-token").read_text())
        self.assertFalse((self.state / ".pending-project.json").exists())

    def test_invalid_pem_leaves_no_partial_project(self):
        self.key.write_text("not a PEM key")
        with self.assertRaisesRegex(ValueError, "private key"):
            self.register()
        self.assertEqual([], list(self.state.iterdir()))

    def test_existing_projects_require_original_secrets_and_passwords(self):
        self.register()
        self.register("second")
        env = self.state / ".env"
        env_bytes = env.read_bytes()
        env.unlink()
        with self.assertRaisesRegex(ValueError, "database credentials"):
            wizard.setup(self.state)
        self.assertFalse(env.exists())
        env.write_bytes(env_bytes)
        first = wizard.secret_paths(self.state, "trial")
        second = wizard.secret_paths(self.state, "second")
        second["worker-key"].write_bytes(first["lead-token"].read_bytes())
        with self.assertRaisesRegex(ValueError, "distinct token"):
            wizard.setup(self.state, check=True)
        second["worker-key"].unlink()
        with self.assertRaisesRegex(ValueError, "Missing credential"):
            wizard.setup(self.state)

    def test_refuses_unregistered_existing_credentials_without_changing_them(self):
        stale = self.state / "secrets/worker/trial/github.pem"
        stale.parent.mkdir(parents=True)
        stale.write_text("from previous installation")
        with self.assertRaisesRegex(ValueError, "original configuration"):
            self.register()
        self.assertEqual("from previous installation", stale.read_text())

    @unittest.skipUnless(sys.platform.startswith("linux") and os.geteuid() == 0, "requires rootful Linux")
    def test_check_detects_an_unreadable_bind_mounted_secret(self):
        self.register()
        path = wizard.secret_paths(self.state, "trial")["webhook-secret"]
        path.chmod(0o600)
        with self.assertRaisesRegex(ValueError, "1000 needs access"):
            wizard.setup(self.state, check=True)


if __name__ == "__main__":
    unittest.main()
