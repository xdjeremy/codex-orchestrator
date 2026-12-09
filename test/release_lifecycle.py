#!/usr/bin/env python3
"""Exercise two packaged versions using real Compose, local registry digests, and synthetic provider data."""
import base64
import contextlib
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tarfile
import tempfile
from unittest.mock import patch
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]
VERSIONS = ("v0.0.1", "v0.0.2")


def load(path):
    loader = SourceFileLoader("release_fixture", str(path))
    module = module_from_spec(spec_from_loader(loader.name, loader))
    loader.exec_module(module)
    return module


def docker(*args, **kwargs):
    return subprocess.run(["docker", *args], check=True, **kwargs)


def output(*args):
    return docker(*args, stdout=subprocess.PIPE, text=True).stdout.strip()


def cleanup(*args):
    subprocess.run(["docker", *args], check=False)


def allow_docker_desktop(state):
    if sys.platform == "darwin":
        # Docker Desktop may present the host uid literally. The parent tempdir is private.
        for folder in ("secrets/api", "secrets/worker", "config"):
            root = state / folder
            for item in [root, *root.rglob("*")]:
                item.chmod(0o755 if item.is_dir() else 0o644)


def configure_project(state):
    tool = load(ROOT / "deploy/project_setup.py")
    project = json.loads((ROOT / "config/projects.example.json").read_text())[0]
    project["id"] = "trial"
    project["rakazoWebhookUrl"] = "https://example.invalid/api/v1/bots/trial/webhook"
    key = subprocess.check_output(["openssl", "genrsa", "2048"], text=True).strip()
    credentials = {name: secrets.token_hex(32) for name in ("webhook-secret", "lead-token", "worker-key")}
    credentials["github.pem"] = key
    with patch("builtins.input", return_value="trial"), patch.object(tool, "ask_project", return_value={
        "project": project, "credentials": credentials,
    }):
        tool.setup(state)
    tool.install_setup(state)
    allow_docker_desktop(state)


def package_images(project, work, stack):
    registry = project + "-registry"
    docker("run", "--rm", "-d", "--name", registry, "-p", "127.0.0.1::5000", "registry:2")
    stack.callback(cleanup, "rm", "-f", registry)
    port = output("port", registry, "5000/tcp").split(":")[-1]
    images = []
    for service in ("api", "worker"):
        tag = f"localhost:{port}/{project}-{service}:test"
        docker("build", "--quiet", "--target", service, "-t", tag, str(ROOT))
        stack.callback(cleanup, "image", "rm", tag)
        docker("push", tag, stdout=subprocess.DEVNULL)
        digests = json.loads(output("image", "inspect", "--format", "{{json .RepoDigests}}", tag))
        images.append(next(ref for ref in digests if ref.startswith(tag.removesuffix(":test") + "@")))
    for tag in VERSIONS:
        subprocess.run([sys.executable, ROOT / "scripts/package-release.py", tag, *images, work / tag], check=True)


def fixture_cli(path, project, assets, isolation):
    cli = load(path)
    cli.PROJECT = project
    cli.RELEASE_URL = assets.as_uri()

    class FixtureDeployment(cli.Deployment):
        def __init__(self, *args):
            super().__init__(*args)
            self.args += ["-f", str(isolation)]

        def networks(self):
            super().networks()
            if (self.state / "current").exists():
                return
            # Use the real login-status check and a synthetic API key in the real named volume.
            self.compose("run", "--rm", "--no-deps", "-T", "orchestrator-worker", "sh", "-eu", "-c",
                         'umask 077; cat > "$CODEX_HOME/auth.json"', input=b'{"OPENAI_API_KEY":"sk-fake-local-test"}')
    cli.Deployment = FixtureDeployment
    return cli


def run_cli(cli, state, *args):
    with patch.object(sys, "argv", ["rakazo-orch", "--state", str(state), *args]):
        cli.main()


def probe(deployment, mode):
    code = (ROOT / "test/release_probe.mjs").read_text()
    return deployment.compose("exec", "-T", "orchestrator-api", "node", "--input-type=module", "-", mode,
                              input=code, stdout=subprocess.PIPE, text=True).stdout


def check_backup(deployment, backup, evidence):
    assert (backup / "VERSION").read_text().strip() == VERSIONS[0]
    sha = evidence["sha"]
    with tarfile.open(backup / "artifacts.tar") as archive:
        assert archive.extractfile(f"./trial/{sha[:2]}/{sha}").read() == base64.b64decode(evidence["patch"])
    deployment.compose("exec", "-T", "db", "createdb", "-U", "postgres", "restored")
    with (backup / "state.dump").open("rb") as dump:
        deployment.compose("exec", "-T", "db", "pg_restore", "--exit-on-error", "-U", "postgres", "-d", "restored", stdin=dump)
    query = """SELECT t->>'threadId', t->'results'->0->>'sha256' FROM rakazo_projects,
      jsonb_array_elements(state->'tickets') AS t WHERE id = 'trial' ORDER BY t->>'id'"""
    rows = deployment.compose("exec", "-T", "db", "psql", "-U", "postgres", "-d", "restored", "-Atc", query,
                              text=True, stdout=subprocess.PIPE).stdout.splitlines()
    assert rows[0].split("|")[1] == sha and rows[1].split("|")[0] == evidence["thread"]


def exercise_live_onboarding(work, assets):
    project = "rakazo-hot-" + uuid4().hex
    state = work / "hot-state"
    state.mkdir()
    fixture = work / "fixture"
    shutil.copytree(ROOT / "test/onboarding", fixture)
    shutil.copyfile(assets / VERSIONS[0] / "pair-project.html", fixture / "pair-project.html")
    for path in [fixture, *fixture.iterdir()]:
        path.chmod(0o755 if path.is_dir() or path.name == "codex" else 0o644)
    handoff = work / "handoff"
    handoff.mkdir()
    handoff.chmod(0o777)  # Private fixture-only handoff inside the temporary directory.
    pem = work / "github-fixture.pem"
    pem.write_bytes(subprocess.check_output(["openssl", "genrsa", "2048"]))
    volumes = [f"{fixture}:/fixture:ro", f"{handoff}:/handoff"]
    isolation = work / "hot-isolation.yaml"
    isolation.write_text("services:\n  orchestrator-api:\n    ports: !reset []\n    volumes: " + json.dumps(volumes)
                         + "\n  orchestrator-worker:\n    environment:\n      NODE_OPTIONS: --import=/fixture/providers.mjs"
                         + "\n      PATH: /fixture:/usr/local/bin:/usr/bin:/bin\n      POLL_INTERVAL_MS: 150"
                         + "\n    volumes: " + json.dumps(volumes) + "\n")
    network = project + "-network"
    with contextlib.ExitStack() as stack:
        stack.enter_context(patch.dict(os.environ, {"ORCHESTRATOR_RAKAZO_NETWORK": network}))
        stack.callback(cleanup, "network", "rm", network)
        stack.callback(cleanup, "volume", "rm", project + "-installer")
        bootstrap = fixture_cli(assets / VERSIONS[0] / "rakazo-orch", project, assets, isolation)
        release = bootstrap.fetch_release(state, VERSIONS[0])
        cli = fixture_cli(release / "scripts/rakazo-orch", project, assets, isolation)
        managed = cli.Deployment(state, release, "host")
        stack.callback(subprocess.run, [*managed.args, "down", "-v", "--remove-orphans"],
                       env=managed.env, check=False)

        def enter_infrastructure(_deployment, *args):
            subprocess.run([sys.executable, release / "deploy/project_setup.py", state, *args], check=True,
                           input=f"https://fixture.invalid\n123456\n42\n{pem}\n", text=True)
            allow_docker_desktop(state)

        with patch.object(cli.Deployment, "configure", enter_infrastructure):
            run_cli(cli, state, "install", VERSIONS[0])
        assert json.loads((state / "config/projects.json").read_text()) == []

        def process_ids():
            ids = managed.compose("ps", "-q", *cli.SERVICES, text=True, stdout=subprocess.PIPE).stdout.split()
            assert len(ids) == 2
            return sorted(output("inspect", "--format", "{{.Id}}:{{.State.StartedAt}}", cid) for cid in ids)

        before = process_ids()
        managed.compose("exec", "-T", "orchestrator-api", "node", "/fixture/probe.mjs")
        assert process_ids() == before
        assert json.loads((state / "config/projects.json").read_text()) == []
        print("Zero-project install and two live onboardings passed without restarting either service.")


def main():
    project = "rakazo-test-" + uuid4().hex
    with tempfile.TemporaryDirectory(prefix=project) as tmp, contextlib.ExitStack() as stack:
        work = Path(tmp).resolve()
        state = work / "state"
        state.mkdir()
        assets = work / "assets"
        package_images(project, assets, stack)
        exercise_live_onboarding(work, assets)
        configure_project(state)
        isolation = work / "isolation.yaml"
        isolation.write_text("services:\n  orchestrator-api:\n    ports: !reset []\n")
        network = project + "-rakazo"
        stack.enter_context(patch.dict(os.environ, {"ORCHESTRATOR_RAKAZO_NETWORK": network}))
        stack.callback(cleanup, "network", "rm", network)
        stack.callback(cleanup, "volume", "rm", project + "-installer")
        bootstrap = fixture_cli(assets / VERSIONS[0] / "rakazo-orch", project, assets, isolation)
        releases = [bootstrap.fetch_release(state, version) for version in VERSIONS]
        first, second = [fixture_cli(path / "scripts/rakazo-orch", project, assets, isolation) for path in releases]
        deployment = first.Deployment(state, releases[0], "host")
        stack.callback(subprocess.run, [*deployment.args, "down", "-v", "--remove-orphans"],
                       env=deployment.env, check=False)
        run_cli(first, state, "install", VERSIONS[0])
        deployment.compose("stop", "orchestrator-worker")
        probe(deployment, "seed")
        deployment.compose("up", "-d", "--wait", "--no-deps", "orchestrator-worker")
        before = json.loads(probe(deployment, "read"))
        run_cli(second, state, "update", VERSIONS[1])
        updated = second.Deployment(state, releases[1], "host")
        assert (state / "current").resolve() == releases[1]
        updated.compose("exec", "-T", "orchestrator-worker", "codex", "login", "status")
        assert json.loads(probe(updated, "read")) == before
        backup, = (state / "backups").iterdir()
        check_backup(updated, backup, before)
        before_id = updated.compose("ps", "-q", "orchestrator-api", stdout=subprocess.PIPE).stdout
        run_cli(second, state, "update", VERSIONS[1])
        assert updated.compose("ps", "-q", "orchestrator-api", stdout=subprocess.PIPE).stdout == before_id
        assert list((state / "backups").iterdir()) == [backup]
        assert updated.maintenance("status") == {"enabled": False, "busy": 0, "jobs": 0, "uncertain": 0, "deliveries": 0}
        print("Passed installation, upgrade, authenticated MCP read, matched backup restore and same-version retry.")


if __name__ == "__main__":
    os.umask(0o077)
    main()
