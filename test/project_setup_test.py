import contextlib
import importlib.util
import io
import json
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

    def install_empty(self):
        with patch("builtins.input", side_effect=["https://rakazo.example/", "123", "456", str(self.key)]):
            wizard.install_setup(self.state)

    def test_install_starts_empty_and_preserves_installation_keys_on_retry(self):
        self.install_empty()
        api = self.state / "secrets/api/_onboarding"
        worker = self.state / "secrets/worker/_onboarding"
        original = {file: file.read_bytes() for file in self.state.rglob("*") if file.is_file()}
        self.assertEqual(wizard.load_projects(self.state), [])
        self.assertEqual(json.loads((worker / "github-profile.json").read_text()),
                         {"githubAppId": "123", "githubInstallationId": "456"})
        self.assertEqual((api / "origin").read_text().strip(), "https://rakazo.example")
        self.assertEqual((api / "data-key").read_bytes(), (worker / "data-key").read_bytes())
        self.assertFalse((api / "github.pem").exists())
        self.assertFalse((worker / "owner-token").exists())
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")), contextlib.redirect_stdout(io.StringIO()) as stdout:
            wizard.install_setup(self.state)
            wizard.install_setup(self.state, check=True)
        self.assertIn((self.state / "onboarding.ready").read_text().strip(), stdout.getvalue())
        self.assertNotIn((api / "owner-token").read_text().strip(), stdout.getvalue())
        self.assertNotIn((api / "data-key").read_text().strip(), stdout.getvalue())
        self.assertEqual(original, {file: file.read_bytes() for file in original})
        (api / "data-key").unlink()
        with self.assertRaisesRegex(ValueError, "Restore the original"):
            wizard.install_setup(self.state)
        self.assertFalse((api / "data-key").exists())

    def test_interrupted_enrollment_key_write_preserves_owner_and_data_key(self):
        write = wizard.write_file

        def interrupted(path, value, **kwargs):
            if path.name == "enrollment-private.pem":
                raise OSError("interrupted")
            write(path, value, **kwargs)

        with patch.object(wizard, "write_file", side_effect=interrupted), self.assertRaisesRegex(OSError, "interrupted"):
            self.install_empty()
        owner = self.state / "secrets/api/_onboarding/owner-token"
        first = owner.read_bytes()
        journal = json.loads((self.state / ".pending-onboarding.json").read_text())
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")):
            wizard.install_setup(self.state)
        self.assertEqual(first, owner.read_bytes())
        self.assertEqual(journal["dataKey"], (owner.parent / "data-key").read_text().strip())
        self.assertFalse((self.state / ".pending-onboarding.json").exists())
        self.assertEqual([], wizard.load_projects(self.state))

    def test_upgrade_reuses_legacy_profile_without_modifying_bindings(self):
        self.register()
        self.register("second")
        original = {file: file.read_bytes() for file in self.state.rglob("*") if file.is_file()}
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")):
            wizard.install_setup(self.state, upgrade=True)
        worker = self.state / "secrets/worker/_onboarding"
        self.assertEqual((worker / "github.pem").read_text().strip(), self.key.read_text().strip())
        self.assertEqual(json.loads((worker / "github-profile.json").read_text())["githubAppId"], "1234")
        self.assertEqual(original, {file: file.read_bytes() for file in original})

    def test_upgrade_prompts_when_legacy_credentials_or_origins_disagree(self):
        self.register()
        self.register("second")
        config = self.state / "config/projects.json"
        projects = json.loads(config.read_text())
        projects[1].update(githubInstallationId="789", rakazoWebhookUrl="https://second.example/api/v1/bots/lead/webhook")
        config.write_text(json.dumps(projects))
        with patch("builtins.input", side_effect=["https://shared.example", "456", "987", str(self.key)]) as ask:
            wizard.install_setup(self.state, upgrade=True)
        self.assertEqual(ask.call_count, 4)
        self.assertEqual(json.loads(config.read_text()), projects)
        api = self.state / "secrets/api/_onboarding"
        self.assertEqual((api / "origin").read_text().strip(), "https://shared.example")
        profile = self.state / "secrets/worker/_onboarding/github-profile.json"
        self.assertEqual(json.loads(profile.read_text())["githubInstallationId"], "987")

    def test_upgrade_missing_legacy_config_never_creates_an_empty_replacement(self):
        self.register()
        config = self.state / "config/projects.json"
        config.unlink()
        with self.assertRaisesRegex(ValueError, "original legacy project list"):
            wizard.install_setup(self.state, upgrade=True)
        self.assertFalse(config.exists())

    @unittest.skipUnless(sys.platform.startswith("linux") and os.geteuid() == 0, "requires rootful Linux")
    def test_check_detects_an_unreadable_bind_mounted_secret(self):
        self.register()
        path = wizard.secret_paths(self.state, "trial")["webhook-secret"]
        path.chmod(0o600)
        with self.assertRaisesRegex(ValueError, "1000 needs access"):
            wizard.setup(self.state, check=True)


if __name__ == "__main__":
    unittest.main()
