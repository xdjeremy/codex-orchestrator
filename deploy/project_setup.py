#!/usr/bin/env python3
"""Create or verify the private project configuration consumed by the Compose services."""

import argparse
import fcntl
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import warnings


SLUG = r"[a-z0-9][a-z0-9-]{0,62}"
API_FILES = ("lead-token", "worker-key")
WORKER_FILES = ("github.pem", "webhook-secret")
ENV_KEYS = ("ORCHESTRATOR_DB_PASSWORD", "ORCHESTRATOR_DB_ADMIN_PASSWORD")
FIELDS = {"id", "repository", "baseBranch", "cloudEnvironment", "githubAppId",
          "githubInstallationId", "rakazoWebhookUrl"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def write_file(path, data, runtime=False):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        temporary = Path(out.name)
        try:
            out.write(data.encode("utf-8"))
            out.flush()
            if runtime and os.geteuid() == 0:
                os.fchown(out.fileno(), 0, 1000)
                os.fchmod(out.fileno(), 0o640)
            os.fsync(out.fileno())
            os.replace(temporary, path)
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if temporary.exists():
                temporary.unlink()


def runtime_dir(path):
    path.mkdir(mode=0o700, exist_ok=True)
    if os.geteuid() == 0:
        os.chown(path, 0, 1000)
        path.chmod(0o750)


def check_runtime_access(path, required):
    # Docker Desktop translates ownership. These checks apply to rootful Linux binds.
    if sys.platform.startswith("linux"):
        permissions = path.stat()
        shift = 6 if permissions.st_uid == 1000 else 3 if permissions.st_gid == 1000 else 0
        require((permissions.st_mode >> shift) & required == required,
                f"Container UID/GID 1000 needs access to {path}.")


def validate_project(p):
    require(isinstance(p, dict) and FIELDS <= p.keys() <= FIELDS | {"maxConcurrent"},
            "Invalid fields in project configuration.")
    require(all(isinstance(p[k], str) and p[k].strip() for k in FIELDS),
            "Missing or invalid project value.")
    require(re.fullmatch(SLUG, p["id"]), "Use a lowercase alphanumeric project slug, optionally with hyphens (up to 63 characters).")
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+", p["repository"])
            and p["repository"].split("/")[1] not in (".", ".."), "Expected a GitHub owner/repo.")
    branch = p["baseBranch"]
    require(re.fullmatch(r"(?!-)[A-Za-z0-9_./-]+", branch) and ".." not in branch
            and not branch.endswith(".") and all(part and not part.startswith(".")
            and not part.endswith(".lock") for part in branch.split("/")), "Invalid GitHub base branch.")
    require(len(p["cloudEnvironment"]) <= 200, "Cloud environment ID is too long.")
    limit = p.get("maxConcurrent", 1)
    require(type(limit) is int and 1 <= limit <= 32, "Concurrency must be an integer from 1 to 32.")
    require(re.fullmatch(r"[A-Za-z0-9]+", p["githubAppId"]) and
            re.fullmatch(r"[1-9][0-9]*", p["githubInstallationId"]), "Invalid GitHub App or installation ID.")
    url = urlsplit(p["rakazoWebhookUrl"])
    require(url.scheme == "https" and url.hostname and url.username is None and url.password is None
            and not url.query and not url.fragment and (url.port is None or url.port > 0)
            and not re.search(r"[\s\\?#]", p["rakazoWebhookUrl"])
            and re.fullmatch(r"/api/v1/bots/[A-Za-z0-9_-]+/webhook", url.path), "Invalid Rakazo HTTPS bot webhook URL.")


def validate_pem(pem):
    require(pem.startswith(("-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----")),
            "Expected an unencrypted GitHub App RSA private key.")
    result = subprocess.run(["openssl", "rsa", "-check", "-noout", "-passin", "pass:"],
                            input=pem.encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(result.returncode == 0, "Invalid GitHub App RSA private key.")


def validate_env(path):
    require(path.is_file(), f"Missing {path}. Restore the original database credentials.")
    values = {}
    for line in path.read_text().splitlines():
        key, separator, value = line.strip().partition("=")
        if separator and key in ENV_KEYS:
            values[key] = value.strip().strip("\"'")
    require(all(values.get(key) for key in ENV_KEYS) and values[ENV_KEYS[0]] != values[ENV_KEYS[1]],
            f"Set two distinct database passwords in {path}. Existing values were preserved.")


def secret_paths(state, slug):
    return {name: state / "secrets" / role / slug / name
            for role, names in (("api", API_FILES), ("worker", WORKER_FILES)) for name in names}


def load_projects(state):
    config = state / "config/projects.json"
    if not config.exists():
        return []
    check_runtime_access(config, 4)
    projects = json.loads(config.read_text())
    require(type(projects) is list and projects, "Expected a nonempty list in projects.json.")
    ids = set()
    tokens = set()
    for project in projects:
        validate_project(project)
        slug = project["id"]
        require(slug not in ids, f"Duplicate project {slug}.")
        ids.add(slug)
        for name, path in secret_paths(state, slug).items():
            require(path.is_file(), f"Missing credential {path}. Restore the original file.")
            check_runtime_access(path.parent.parent, 1)
            check_runtime_access(path.parent, 1)
            check_runtime_access(path, 4)
            value = path.read_text().strip()
            require(len(value) >= 24, f"Missing or short credential in {path}.")
            if name in API_FILES:
                require(value not in tokens, "Each project and role needs a distinct token.")
                tokens.add(value)
            if name == "github.pem":
                validate_pem(value)
    validate_env(state / ".env")
    return projects


def ask_project(slug):
    p = {"id": slug, "repository": input("GitHub owner/repo: ").strip(),
         "baseBranch": input("Default branch [main]: ").strip() or "main",
         "cloudEnvironment": input("Published Codex Cloud environment ID: ").strip(),
         "maxConcurrent": int(input("Maximum concurrent tickets [1]: ").strip() or "1"),
         "githubAppId": input("GitHub App ID: ").strip(),
         "githubInstallationId": input("GitHub App installation ID: ").strip(),
         "rakazoWebhookUrl": input("Rakazo lead's HTTPS webhook URL: ").strip()}
    validate_project(p)
    pem = Path(input("Path to the GitHub App private key (.pem): ").strip()).expanduser().read_text().strip()
    validate_pem(pem)
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        secret = getpass.getpass("Rakazo webhook signing secret (hidden): ").strip()
    require(len(secret) >= 24, "Rakazo webhook signing secret must contain at least 24 characters.")
    credentials = {"github.pem": pem, "webhook-secret": secret,
                   "lead-token": secrets.token_hex(32), "worker-key": secrets.token_hex(32)}
    return {"project": p, "credentials": credentials}


def setup(state, check=False):
    config = state / "config/projects.json"
    pending = state / ".pending-project.json"
    projects = load_projects(state)
    if check:
        require(not pending.exists(), "Interrupted project setup. Rerun project setup to finish.")
        require(projects, f"No configured projects in {config}.")
        print(f"Verified {len(projects)} configured project(s).")
        return

    if pending.exists():
        registration = json.loads(pending.read_text())
        slug = registration["project"]["id"]
        validate_project(registration["project"])
        print(f"Finishing interrupted setup for {slug}.")
    else:
        slug = input("Rakazo project slug: ").strip()
        require(re.fullmatch(SLUG, slug), "Invalid project slug. Use lowercase letters, digits and hyphens.")
        if any(p["id"] == slug for p in projects):
            print(f"Verified existing project {slug}.")
            return
        require(not any(path.parent.exists() for path in secret_paths(state, slug).values()),
                f"Found credentials for unregistered project {slug}. Restore its original configuration.")
        if (state / ".env").exists():
            validate_env(state / ".env")
        registration = ask_project(slug)
        # Journal the binding and new credentials together before touching mounted files.
        write_file(pending, json.dumps(registration))

    env = state / ".env"
    if not env.exists():
        write_file(env, "".join(f"{key}={secrets.token_hex(32)}\n" for key in ENV_KEYS))
    validate_env(env)
    (state / "secrets").mkdir(mode=0o700, exist_ok=True)
    for name, path in secret_paths(state, slug).items():
        runtime_dir(path.parent.parent)
        runtime_dir(path.parent)
        value = registration["credentials"][name] + "\n"
        if path.exists():
            require(path.read_text() == value, f"Credential conflicts with pending setup: {path}")
        else:
            write_file(path, value, runtime=True)
    existing = next((p for p in projects if p["id"] == slug), None)
    if existing:
        require(existing == registration["project"], "Project binding conflicts with pending setup.")
    else:
        runtime_dir(config.parent)
        projects.append(registration["project"])
        write_file(config, json.dumps(projects, indent=2) + "\n", runtime=True)
    pending.unlink()
    print(f"Configured {slug}. Private MCP URL: http://orchestrator-api:8080/mcp/{slug}")
    print(f"Rakazo bearer token: {state}/secrets/api/{slug}/lead-token")
    print(f"Codex Cloud HTTP network secret: {state}/secrets/api/{slug}/worker-key")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path)
    parser.add_argument("--check", action="store_true", help="validate project configuration without prompting")
    args = parser.parse_args()
    if sys.platform.startswith("linux") and os.geteuid() not in (0, 1000):
        raise ValueError("Run as root or UID 1000 so the service containers can read their credentials.")
    os.umask(0o077)
    state = args.state.resolve()
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(state, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        setup(state, args.check)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except (EOFError, KeyboardInterrupt, OSError, ValueError, getpass.GetPassWarning) as error:
        sys.exit(f"Project setup stopped: {error or 'input interrupted'}.")
