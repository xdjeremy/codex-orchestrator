#!/usr/bin/env python3
"""Prepare the installation-wide credentials and verify existing project bindings."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit


SLUG = r"[a-z0-9][a-z0-9-]{0,62}"
API_FILES = ("lead-token", "worker-key")
WORKER_FILES = ("webhook-secret",)
ENV_KEYS = ("ORCHESTRATOR_DB_PASSWORD", "ORCHESTRATOR_DB_ADMIN_PASSWORD")
FIELDS = {"id", "repository", "cloudEnvironment", "rakazoWebhookUrl"}
LEGACY_FIELDS = {"baseBranch", "githubAppId", "githubInstallationId"}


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
    require(isinstance(p, dict) and FIELDS <= p.keys() <= FIELDS | LEGACY_FIELDS | {"maxConcurrent"},
            "Invalid fields in project configuration.")
    require(all(isinstance(p[k], str) and p[k].strip() for k in FIELDS),
            "Missing or invalid project value.")
    require(re.fullmatch(SLUG, p["id"]), "Use a lowercase alphanumeric project slug, optionally with hyphens (up to 63 characters).")
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+", p["repository"])
            and p["repository"].split("/")[1] not in (".", ".."), "Expected a GitHub owner/repo.")
    if "baseBranch" in p:
        branch = p["baseBranch"]
        require(isinstance(branch, str) and re.fullmatch(r"(?!-)[A-Za-z0-9_./-]+", branch) and ".." not in branch
                and not branch.endswith(".") and all(part and not part.startswith(".")
                and not part.endswith(".lock") for part in branch.split("/")), "Invalid legacy base branch.")
    require(len(p["cloudEnvironment"]) <= 200, "Cloud environment ID is too long.")
    limit = p.get("maxConcurrent", 1)
    require(type(limit) is int and 1 <= limit <= 32, "Concurrency must be an integer from 1 to 32.")
    url = urlsplit(p["rakazoWebhookUrl"])
    require(url.scheme == "https" and url.hostname and url.username is None and url.password is None
            and not url.query and not url.fragment and (url.port is None or url.port > 0)
            and not re.search(r"[\s\\?#]", p["rakazoWebhookUrl"])
            and re.fullmatch(r"/api/v1/bots/[A-Za-z0-9_-]+/webhook", url.path), "Invalid Rakazo HTTPS bot webhook URL.")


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
    require(type(projects) is list, "Expected a list in projects.json.")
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
    validate_env(state / ".env")
    return projects


def finish_legacy_project(state, pending):
    config = state / "config/projects.json"
    projects = load_projects(state)
    registration = json.loads(pending.read_text())
    validate_project(registration["project"])
    slug = registration["project"]["id"]
    print(f"Finishing interrupted setup for {slug}.")
    env = state / ".env"
    if not env.exists():
        write_file(env, "".join(f"{key}={secrets.token_hex(32)}\n" for key in ENV_KEYS))
    validate_env(env)
    (state / "secrets").mkdir(mode=0o700, exist_ok=True)
    paths = secret_paths(state, slug)
    if "github.pem" in registration["credentials"]:
        # Complete interrupted v0.1 writes so its original release can still be restored.
        paths["github.pem"] = state / "secrets/worker" / slug / "github.pem"
    for name, path in paths.items():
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


def https_origin(value):
    url = urlsplit(value)
    require(url.scheme == "https" and url.hostname and not url.username and not url.password
            and url.path in ("", "/") and not url.query and not url.fragment
            and not re.search(r"[\s\\?#@]", value) and (url.port is None or url.port > 0),
            "Enter the existing Rakazo HTTPS origin, e.g. https://rakazo.example.com.")
    hostname = url.hostname.lower()
    if ":" in hostname:
        hostname = "[" + hostname + "]"
    return "https://" + hostname + (f":{url.port}" if url.port not in (None, 443) else "")


def installation_origin(projects):
    origins = set()
    for project in projects:
        webhook = urlsplit(project["rakazoWebhookUrl"])
        origins.add(https_origin(f"{webhook.scheme}://{webhook.netloc}"))
    if len(origins) == 1:
        return origins.pop()
    return https_origin(input("Existing Rakazo HTTPS origin: ").strip())


def installation_files(state, record):
    api = state / "secrets/api/_onboarding"
    worker = state / "secrets/worker/_onboarding"
    files = {
        api / "owner-token": record["ownerToken"],
        api / "origin": record["origin"],
        api / "enrollment-private.pem": record["enrollmentKey"],
        api / "data-key": record["dataKey"],
        worker / "data-key": record["dataKey"],
    }
    if "githubPem" in record:
        # Replay a v0.2 journal exactly for rollback. New installations never create these files.
        files[worker / "github-profile.json"] = json.dumps({k: record[k] for k in ("githubAppId", "githubInstallationId")})
        files[worker / "github.pem"] = record["githubPem"]
    return files


def verify_installation(state):
    api = state / "secrets/api/_onboarding"
    worker = state / "secrets/worker/_onboarding"
    for directory, files in (
        (api, ("owner-token", "data-key", "origin", "enrollment-private.pem")),
        (worker, ("data-key",)),
    ):
        for parent in (directory.parent, directory):
            check_runtime_access(parent, 1)
        for filename in files:
            path = directory / filename
            require(path.is_file(), f"Missing {path}. Restore the original installation credential.")
            check_runtime_access(path, 4)

    key = (api / "data-key").read_text().strip()
    owner = (api / "owner-token").read_text().strip()
    require(re.fullmatch(r"[a-f0-9]{64}", key) and key == (worker / "data-key").read_text().strip()
            and len(owner) >= 32 and owner != key, "Invalid or mismatched installation credentials.")
    https_origin((api / "origin").read_text().strip())
    der = subprocess.check_output(["openssl", "pkey", "-in", str(api / "enrollment-private.pem"),
                                   "-passin", "pass:", "-pubout", "-outform", "DER"], stderr=subprocess.DEVNULL)
    return hashlib.sha256(der).hexdigest()


def install_setup(state, *, check=False, upgrade=False):
    marker = state / "onboarding.ready"
    pending = state / ".pending-onboarding.json"
    config = state / "config/projects.json"
    if (state / ".pending-project.json").exists():
        require(not check, "Interrupted legacy project setup. Resume the installation or upgrade.")
        finish_legacy_project(state, state / ".pending-project.json")
    if check or upgrade or marker.exists():
        require(config.is_file(), f"Missing {config}. Restore the original legacy project list.")
    projects = load_projects(state)
    if not marker.exists():
        require(not check, "Installation onboarding has not been initialized.")
        if pending.exists():
            record = json.loads(pending.read_text())
        else:
            require(not any((state / "secrets" / role / "_onboarding").exists() for role in ("api", "worker")),
                    "Incomplete installation credentials without a setup journal. Restore the matching backup.")
            record = {
                "origin": installation_origin(projects),
                "ownerToken": secrets.token_hex(32),
                "dataKey": secrets.token_hex(32),
                "enrollmentKey": subprocess.check_output(["openssl", "genrsa", "3072"],
                                                        stderr=subprocess.DEVNULL, text=True).strip(),
            }
            write_file(pending, json.dumps(record))
        env = state / ".env"
        if not env.exists():
            write_file(env, "".join(f"{key}={secrets.token_hex(32)}\n" for key in ENV_KEYS))
        validate_env(env)
        (state / "secrets").mkdir(mode=0o700, exist_ok=True)
        for path, value in installation_files(state, record).items():
            runtime_dir(path.parent.parent)
            runtime_dir(path.parent)
            if path.exists():
                require(path.read_text() == value + "\n", f"Credential conflicts with setup journal: {path}")
            else:
                write_file(path, value + "\n", runtime=True)
        if not config.exists():
            runtime_dir(config.parent)
            write_file(config, "[]\n", runtime=True)
        fingerprint = verify_installation(state)
        write_file(marker, fingerprint + "\n")
    else:
        fingerprint = verify_installation(state)
        require(marker.read_text().strip() == fingerprint, "Enrollment key differs from the recorded installation key.")
    pending.unlink(missing_ok=True)
    print(f"Owner MCP URL: http://orchestrator-api:8080/owner/mcp")
    print(f"Owner bearer token file: {state}/secrets/api/_onboarding/owner-token")
    print(f"Trusted enrollment fingerprint (SHA-256 of SPKI DER): {fingerprint}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="verify the installed credentials without prompting")
    mode.add_argument("--upgrade", action="store_true", help="initialize owner onboarding on an existing deployment")
    args = parser.parse_args()
    if sys.platform.startswith("linux") and os.geteuid() not in (0, 1000):
        raise ValueError("Run as root or UID 1000 so the service containers can read their credentials.")
    os.umask(0o077)
    state = args.state.resolve()
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(state, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        install_setup(state, check=args.check, upgrade=args.upgrade)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except (EOFError, KeyboardInterrupt, OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"Project setup stopped: {error or 'input interrupted'}.")
