import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
API_IMAGE = "ghcr.io/xdjeremy/codex-orchestrator-api@sha256:" + "a" * 64
WORKER_IMAGE = "ghcr.io/xdjeremy/codex-orchestrator-worker@sha256:" + "b" * 64


class ReleaseBundleTest(unittest.TestCase):
    def test_reproducible_installable_bundle(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            destination = root / "assets"
            command = [sys.executable, ROOT / "scripts/package-release.py", "v1.2.3", API_IMAGE, WORKER_IMAGE, destination]
            subprocess.run(command, check=True)
            checksums = (destination / "SHA256SUMS").read_text()
            for line in checksums.splitlines():
                checksum, filename = line.split()
                self.assertEqual(hashlib.sha256((destination / filename).read_bytes()).hexdigest(), checksum)
            subprocess.run(command, check=True)
            self.assertEqual((destination / "SHA256SUMS").read_text(), checksums)

            with tarfile.open(destination / "rakazo-orch-v1.2.3.tar.gz") as archive:
                self.assertEqual(archive.extractfile("VERSION").read(), b"v1.2.3\n")
                self.assertEqual(archive.extractfile("scripts/rakazo-orch").read(), (destination / "rakazo-orch").read_bytes())
                for member in ("scripts/rakazo-orch", "deploy/postgres-init.sh", "scripts/install-worker-kit.sh"):
                    self.assertTrue(archive.getmember(member).mode & 0o111)
                self.assertIn("deploy/project_setup.py", archive.getnames())
                self.assertEqual((destination / "pair-project.html").read_bytes(), archive.extractfile("deploy/pair-project.html").read())
                self.assertIn("  pair-project.html\n", checksums)
                self.assertNotIn(".env", archive.getnames())
                # Only the generated Compose file is needed for this offline validation.
                compose = root / "compose.yaml"
                compose.write_bytes(archive.extractfile("compose.yaml").read())

            environment = {
                **os.environ,
                "RAKAZO_ORCH_STATE": str(root / "state"),
                "ORCHESTRATOR_DB_ADMIN_PASSWORD": "test-admin",
                "ORCHESTRATOR_DB_PASSWORD": "test-user",
                "ORCHESTRATOR_RAKAZO_NETWORK": "test-private",
            }
            raw = subprocess.check_output(["docker", "compose", "-f", str(compose), "config", "--format", "json"], env=environment)
            spec = json.loads(raw)
            services = spec["services"]
            for name, expected in (("orchestrator-api", API_IMAGE), ("orchestrator-worker", WORKER_IMAGE), ("migrate", API_IMAGE)):
                self.assertEqual(services[name]["image"], expected)
                self.assertNotIn("build", services[name])
            for service, name in (("orchestrator-api", "api"), ("orchestrator-worker", "worker")):
                binds = {item["source"] for item in services[service]["volumes"] if item["type"] == "bind"}
                self.assertEqual(binds, {str(root / "state/config/projects.json"), str(root / "state/secrets" / name)})
            self.assertEqual(spec["networks"]["rakazo"]["name"], "test-private")
            self.assertEqual(services["orchestrator-api"]["ports"][0]["host_ip"], "127.0.0.1")
            self.assertIn("postgresql://orchestrator:test-user@", services["migrate"]["environment"]["DATABASE_URL"])

    def test_rejects_mutable_image_and_non_version_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            cases = [("v1.2.3", "ghcr.io/xdjeremy/codex-orchestrator-api:latest"), ("main", API_IMAGE)]
            for version, image in cases:
                proc = subprocess.run(
                    [sys.executable, ROOT / "scripts/package-release.py", version, image, WORKER_IMAGE, tmp],
                    capture_output=True,
                )
                self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(list(Path(tmp).iterdir()), [])
