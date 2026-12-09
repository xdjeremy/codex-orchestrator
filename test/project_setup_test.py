import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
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
        self.api = self.state / "secrets/api/_onboarding"
        self.worker = self.state / "secrets/worker/_onboarding"
        self.config = self.state / "config/projects.json"

    def legacy_journal(self, slug="trial", origin="https://rakazo.example"):
        project = {"id": slug, "repository": "test/disposable", "baseBranch": "main", "cloudEnvironment": slug + "-env",
                   "maxConcurrent": 1, "githubAppId": "123", "githubInstallationId": "456",
                   "rakazoWebhookUrl": origin + "/api/v1/bots/lead-1/webhook"}
        credentials = {name: secrets.token_hex(32) for name in ("webhook-secret", "lead-token", "worker-key")}
        credentials["github.pem"] = "obsolete fixture key"
        journal = self.state / ".pending-project.json"
        wizard.write_file(journal, json.dumps({"project": project, "credentials": credentials}))
        return journal

    def install_empty(self):
        with patch("builtins.input", side_effect=["https://rakazo.example/"]) as ask:
            wizard.install_setup(self.state)
        ask.assert_called_once_with("Existing Rakazo HTTPS origin: ")

    def test_install_starts_empty_and_preserves_installation_keys_on_retry(self):
        self.install_empty()
        original = {file: file.read_bytes() for file in self.state.rglob("*") if file.is_file()}
        self.assertEqual(wizard.load_projects(self.state), [])
        self.assertEqual({file.name for file in self.worker.iterdir()}, {"data-key"})
        self.assertEqual((self.api / "origin").read_text().strip(), "https://rakazo.example")
        self.assertEqual((self.api / "data-key").read_bytes(), (self.worker / "data-key").read_bytes())
        self.assertFalse(list(self.state.rglob("github*")))
        self.assertEqual(0, (self.state / ".env").stat().st_mode & 0o077)
        self.assertEqual(0, (self.api / "owner-token").stat().st_mode & 0o007)
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")), contextlib.redirect_stdout(io.StringIO()) as stdout:
            wizard.install_setup(self.state)
            wizard.install_setup(self.state, check=True)
        self.assertIn((self.state / "onboarding.ready").read_text().strip(), stdout.getvalue())
        self.assertNotIn((self.api / "owner-token").read_text().strip(), stdout.getvalue())
        self.assertNotIn((self.api / "data-key").read_text().strip(), stdout.getvalue())
        self.assertEqual(original, {file: file.read_bytes() for file in original})
        (self.api / "data-key").unlink()
        with self.assertRaisesRegex(ValueError, "Restore the original"):
            wizard.install_setup(self.state)
        self.assertFalse((self.api / "data-key").exists())

    def test_interrupted_v02_enrollment_preserves_owner_and_data_key(self):
        write = wizard.write_file

        def interrupted(path, value, **kwargs):
            if path.name == "enrollment-private.pem":
                raise OSError("interrupted")
            write(path, value, **kwargs)

        with patch.object(wizard, "write_file", side_effect=interrupted), self.assertRaisesRegex(OSError, "interrupted"):
            self.install_empty()
        owner = self.api / "owner-token"
        first = owner.read_bytes()
        pending = self.state / ".pending-onboarding.json"
        journal = json.loads(pending.read_text())
        # An interrupted v0.2 setup includes the historical profile and an unrelated GitHub key.
        journal.update(githubAppId="123", githubInstallationId="456", githubPem="obsolete fixture key")
        pending.write_text(json.dumps(journal))
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")):
            wizard.install_setup(self.state)
        self.assertEqual(first, owner.read_bytes())
        self.assertEqual(journal["dataKey"], (self.worker / "data-key").read_text().strip())
        self.assertEqual(journal["githubPem"], (self.worker / "github.pem").read_text().strip())
        self.assertFalse(pending.exists())

    def test_upgrading_v02_ignores_retired_credentials_and_keeps_owner_fingerprint(self):
        self.install_empty()
        legacy = self.worker / "github-profile.json"
        legacy.write_text("retired GitHub App profile")
        # The PEM has already been removed. Existing profile is left untouched for the operator.
        original = {file: file.read_bytes() for file in self.state.rglob("*") if file.is_file()}
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")):
            wizard.install_setup(self.state, upgrade=True)
            wizard.install_setup(self.state, check=True)
        self.assertEqual(original, {file: file.read_bytes() for file in original})
        self.assertFalse((self.worker / "github.pem").exists())

    def test_legacy_project_journal_replays_partial_credential_writes_on_upgrade(self):
        pending = self.legacy_journal()
        write = wizard.write_file

        def interrupted(path, value, **kwargs):
            if path.name == "worker-key":
                raise OSError("interrupted")
            write(path, value, **kwargs)

        with patch.object(wizard, "write_file", side_effect=interrupted), self.assertRaisesRegex(OSError, "interrupted"):
            wizard.install_setup(self.state, upgrade=True)
        self.assertFalse(self.config.exists())
        lead = wizard.secret_paths(self.state, "trial")["lead-token"]
        saved = lead.read_bytes()
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")):
            wizard.install_setup(self.state, upgrade=True)
            wizard.install_setup(self.state, check=True)
        self.assertEqual(saved, lead.read_bytes())
        self.assertFalse(pending.exists())
        self.assertEqual(["trial"], [p["id"] for p in wizard.load_projects(self.state)])
        self.assertEqual((self.api / "origin").read_text().strip(), "https://rakazo.example")

    def test_legacy_bindings_and_role_credentials_survive_without_github_fields_or_pem(self):
        wizard.finish_legacy_project(self.state, self.legacy_journal())
        projects = json.loads(self.config.read_text())
        projects[0].pop("githubAppId")
        projects[0].pop("githubInstallationId")
        self.config.write_text(json.dumps(projects))
        (self.state / "secrets/worker/trial/github.pem").unlink()
        original = {file: file.read_bytes() for file in self.state.rglob("*") if file.is_file()}
        with patch("builtins.input", side_effect=AssertionError("unexpected prompt")):
            wizard.install_setup(self.state, upgrade=True)
        self.assertFalse(list(self.state.rglob("github*")))
        self.assertEqual(original, {file: file.read_bytes() for file in original})

    def test_upgrade_prompts_only_for_origin_when_legacy_origins_disagree(self):
        wizard.finish_legacy_project(self.state, self.legacy_journal())
        wizard.finish_legacy_project(self.state, self.legacy_journal("other", "https://other.example"))
        with patch("builtins.input", side_effect=["https://shared.example"]) as ask:
            wizard.install_setup(self.state, upgrade=True)
        ask.assert_called_once_with("Existing Rakazo HTTPS origin: ")
        self.assertEqual((self.api / "origin").read_text().strip(), "https://shared.example")

    def test_existing_projects_require_original_role_secrets_and_passwords(self):
        wizard.finish_legacy_project(self.state, self.legacy_journal())
        wizard.finish_legacy_project(self.state, self.legacy_journal("second"))
        env = self.state / ".env"
        env_bytes = env.read_bytes()
        env.unlink()
        with self.assertRaisesRegex(ValueError, "database credentials"):
            wizard.install_setup(self.state, upgrade=True)
        self.assertFalse(env.exists())
        env.write_bytes(env_bytes)
        first = wizard.secret_paths(self.state, "trial")
        second = wizard.secret_paths(self.state, "second")
        second["worker-key"].write_bytes(first["lead-token"].read_bytes())
        with self.assertRaisesRegex(ValueError, "distinct token"):
            wizard.install_setup(self.state, upgrade=True)
        second["worker-key"].unlink()
        with self.assertRaisesRegex(ValueError, "Missing credential"):
            wizard.install_setup(self.state, upgrade=True)

    def test_upgrade_missing_legacy_config_never_creates_an_empty_replacement(self):
        self.install_empty()
        self.config.unlink()
        with self.assertRaisesRegex(ValueError, "original legacy project list"):
            wizard.install_setup(self.state, upgrade=True)
        self.assertFalse(self.config.exists())

    @unittest.skipUnless(sys.platform.startswith("linux") and os.geteuid() == 0, "requires rootful Linux")
    def test_check_detects_an_unreadable_bind_mounted_secret(self):
        wizard.finish_legacy_project(self.state, self.legacy_journal())
        path = wizard.secret_paths(self.state, "trial")["webhook-secret"]
        path.chmod(0o600)
        with self.assertRaisesRegex(ValueError, "1000 needs access"):
            wizard.install_setup(self.state, upgrade=True)


if __name__ == "__main__":
    unittest.main()
