#!/usr/bin/env python3
"""Rakazo Cloud worktree client. Uses Python's standard library and Git."""

import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

PSTACK_PIN = "dd13d7a8dd3fce3f477e57ecdd2e75775c8adbd4"
SHA = re.compile(r"[a-f0-9]{40}")
REPOSITORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+")
SECRET = "RAKAZO_WORKER_SECRET"
ORIGIN = "RAKAZO_WORKER_ORIGIN"
MAX_OUTPUT = 2048
MAX_CHECKS = 8000
MAX_PATCH = 12 * 1024 * 1024
MAX_SUMMARY = 64 * 1024


class WorkerError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def configured_origin():
    origin = os.environ.get(ORIGIN, "")
    try:
        url = urlsplit(origin)
        if (url.scheme == "https" and url.hostname and url.port in (None, 443)
                and not any((url.username, url.password))
                and url.netloc.lower() in (url.hostname, f"{url.hostname}:443")
                and re.fullmatch(r"[a-z0-9]+(?:[-.][a-z0-9]+)*", url.hostname)
                and url.path in ("", "/") and "?" not in origin and "#" not in origin
                and origin.isascii() and not any(char.isspace() for char in origin)):
            return f"https://{url.hostname}"
    except ValueError:
        pass
    raise WorkerError(f"{ORIGIN} must be a trusted HTTPS origin with no path or credentials.")


def redacted(text, secrets):
    for secret in sorted(filter(None, secrets), key=len, reverse=True):
        text = text.replace(secret, "[redacted]")
    return text


def sanitized(value, secrets):
    if isinstance(value, str):
        return redacted(value, secrets)
    if isinstance(value, list):
        return [sanitized(item, secrets) for item in value]
    if isinstance(value, dict):
        return {redacted(key, secrets): sanitized(item, secrets) for key, item in value.items()}
    return value


def safe_print(payload, secrets):
    print(json.dumps(sanitized(payload, secrets), ensure_ascii=False))


def request(origin, route, body, key, token=None):
    payload = json.dumps(body).encode("utf-8")
    headers = {"Content-Type": "application/json", "X-Orchestrator-Project-Key": key}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = Request(f"{origin}/orchestrator/worker/v1/{route}", payload, headers=headers, method="POST")
    opener = build_opener(NoRedirect())
    try:
        with opener.open(req, timeout=30) as response:
            raw = response.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise WorkerError(f"{route} response exceeded the allowed size.")
        data = json.loads(raw)
    except HTTPError as exc:
        exc.close()
        raise WorkerError(f"{route} returned HTTP {exc.code}.") from None
    except (OSError, URLError):
        raise WorkerError(f"Could not connect to the configured Rakazo origin for {route}.") from None
    except (ValueError, UnicodeError):
        raise WorkerError(f"{route} returned invalid JSON.") from None
    if not isinstance(data, dict):
        raise WorkerError(f"{route} returned an invalid response.")
    return data


def show_updates(origin, key, token, secrets):
    cursor = None
    while True:
        query = {} if cursor is None else {"afterSequence": cursor}
        page = request(origin, "updates", query, key, token)
        safe_print(page, secrets)
        following = page.get("nextSequence")
        if following is None:
            return
        if type(following) is not int or following <= (cursor or 0):
            raise WorkerError("Invalid ticket update cursor.")
        cursor = following


def git(*args, cwd=None, index=None):
    # The current worktree, repo identity and temporary index must be resolved
    # independently of inherited Git routing options.
    env = {name: value for name, value in os.environ.items()
           if name not in (SECRET, ORIGIN) and not name.startswith("GIT_")}
    if index is not None:
        env["GIT_INDEX_FILE"] = str(index)
    completed = subprocess.run(
        ["git", *args], cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    if completed.returncode:
        raise WorkerError(f"git {args[0]} failed (exit {completed.returncode}).")
    return completed.stdout


def canonical_repository(remote):
    if remote.lower().startswith("git@github.com:"):
        path = remote[len("git@github.com:"):]
    else:
        try:
            url = urlsplit(remote)
            if url.hostname != "github.com":
                return None
            if not ((url.scheme == "https" and url.port in (None, 443))
                    or (url.scheme == "ssh" and url.username == "git"
                        and url.port in (None, 22))):
                return None
        except ValueError:
            return None
        path = url.path[1:]
    path = path.rstrip("/")
    if path.endswith(".git"):
        path = path[:-4]
    return path.lower() if REPOSITORY.fullmatch(path) else None


def verify_checkout(root, repository, base_sha, refresh):
    if not REPOSITORY.fullmatch(repository) or not SHA.fullmatch(base_sha):
        raise WorkerError("Expected a GitHub owner/repository and a full lowercase base SHA.")
    actual = canonical_repository(git("remote", "get-url", "origin", cwd=root).decode().strip())
    if actual != repository.lower():
        raise WorkerError("This checkout's GitHub origin is different from the expected repository.")
    if refresh:
        git("merge-base", "--is-ancestor", base_sha, "HEAD", cwd=root)
    elif (git("rev-parse", "HEAD", cwd=root).decode().strip() != base_sha
          or git("status", "--porcelain=v1", "--untracked-files=all", cwd=root)):
        raise WorkerError("Initial checkout must be clean and match the expected base SHA.")
    pinned = git("show", f"{base_sha}:.rakazo/pstack.lock", cwd=root).decode().strip()
    required = {".rakazo/worker.py", ".rakazo/WORKFLOW.md", ".agents/skills/poteto-mode/SKILL.md",
                ".agents/skills/poteto-mode/worker.md"}
    tracked = git("ls-tree", "-z", base_sha, "--", *sorted(required), cwd=root)
    files = {entry.split(b"\t", 1)[1].decode() for entry in tracked.split(b"\0")
             if entry.startswith((b"100644 blob ", b"100755 blob "))}
    if pinned != PSTACK_PIN or files != required:
        raise WorkerError("The checkout is missing the pinned pstack worker kit.")
    return actual


def write_state(path, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as temporary:
        name = temporary.name
        json.dump(state, temporary)
    os.replace(name, path)


def valid_token(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[!-~]{1,8192}", value))


def claim_token(path, run_id):
    # Keep the same bootstrap credential if Cloud lost the HTTP response.
    pending = json.loads(path.read_text()) if path.exists() else {}
    if pending.get("runId") == run_id:
        return pending["token"]
    token = secrets.token_urlsafe(32)
    write_state(path, {"runId": run_id, "token": token})
    return token


def initialize(args, origin, key, root, path, state):
    if state and args.base_sha is None and state.get("runId") != args.run_id:
        raise WorkerError("A fresh ticket needs a new Cloud worktree.")
    base_sha = args.base_sha or (state or {}).get("baseSha") or git("rev-parse", "HEAD", cwd=root).decode().strip()
    binding = {
        "origin": origin, "project": args.project,
        "repository": args.repository.lower(), "baseSha": base_sha,
    }
    if state and any(state.get(name) != value for name, value in binding.items()):
        raise WorkerError("This worktree already belongs to a different Rakazo run.")
    repository = verify_checkout(root, args.repository, base_sha, refresh=bool(state))
    body = {"project": args.project, "runId": args.run_id, "nonce": args.nonce}
    if args.base_sha is None or (state and state.get("reportsCheckout")):
        body.update(repository=repository, baseSha=base_sha,
                    clientToken=claim_token(path.with_name("pending-claim.json"), args.run_id))
    data = request(origin, "claim", body, key)
    if (not isinstance(data.get("repository"), str)
            or data["repository"].lower() != binding["repository"]
            or data.get("baseSha") != base_sha
            or data.get("deliverable") not in ("code", "investigation")
            or not isinstance(data.get("ticketId"), str) or not data["ticketId"]
            or not valid_token(data.get("token"))
            or ("clientToken" in body and body["clientToken"] != data["token"])
            or (state and data["ticketId"] != state.get("ticketId"))):
        raise WorkerError("Claim returned a different or invalid ticket binding.")
    write_state(path, {**binding, "runId": args.run_id, "ticketId": data["ticketId"],
                       "token": data["token"], "deliverable": data["deliverable"],
                       "reportsCheckout": "clientToken" in body})
    safe_print({name: data[name] for name in ("ticketId", "repository", "baseSha", "deliverable")},
               (key, data["token"], args.nonce))


def record_check(command, root, state_root, secrets):
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        raise WorkerError("Supply a check command after --.")
    env = {name: value for name, value in os.environ.items() if name not in (SECRET, ORIGIN)}
    with tempfile.TemporaryFile() as output:
        try:
            status = subprocess.call(command, cwd=root, env=env, stdout=output,
                                     stderr=subprocess.STDOUT)
        except OSError:
            output.write(b"Check command could not be started.\n")
            status = 127
        output.seek(max(0, output.tell() - MAX_OUTPUT))
        truncated = output.tell() > 0
        tail = output.read(MAX_OUTPUT).decode("utf-8", errors="replace")
    head = shlex.join([redacted(arg, secrets) for arg in command])[:MAX_OUTPUT]
    evidence = redacted(tail, secrets)
    entry = f"$ {head}\nexit {status}\n"
    if truncated:
        entry += "[showing final output]\n"
    entry += evidence + "\n"
    path = state_root / "checks.txt"
    prior = path.read_text() if path.exists() else ""
    combined = prior + entry
    if len(combined) > MAX_CHECKS:
        marker = "[earlier check evidence omitted]\n"
        combined = marker + combined[-(MAX_CHECKS - len(marker)):]
    path.write_text(combined)
    print(entry, end="")
    return status if status >= 0 else 128 - status


def make_patch(root, state_root, base_sha):
    with tempfile.TemporaryDirectory(dir=state_root) as temp:
        index = Path(temp) / "index"
        git("read-tree", base_sha, cwd=root, index=index)
        git("add", "--all", "--", ".", cwd=root, index=index)
        return git("diff", "--cached", "--binary", "--full-index", "--no-ext-diff",
                   "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/",
                   base_sha, "--", cwd=root, index=index)


def upload(args, root, state_root, state, origin, key, secrets):
    verify_checkout(root, state["repository"], state["baseSha"], refresh=True)
    patch = make_patch(root, state_root, state["baseSha"])
    if not patch and state.get("deliverable") != "investigation":
        raise WorkerError("The worktree has no deliverable changes.")
    if len(patch) > MAX_PATCH:
        raise WorkerError("The patch exceeds the 12 MiB upload limit.")
    if len(args.summary.encode("utf-8")) > MAX_SUMMARY:
        raise WorkerError("The summary exceeds the 64 KiB upload limit.")
    if any(value.encode() in patch for value in filter(None, secrets)):
        raise WorkerError("The patch contains worker credentials.")
    checks_path = state_root / "checks.txt"
    checks = checks_path.read_text() if checks_path.exists() else "No checks were run."
    data = request(origin, "result", {
        "baseSha": state["baseSha"],
        "patchBase64": base64.b64encode(patch).decode("ascii"),
        "sha256": hashlib.sha256(patch).hexdigest(),
        "checks": redacted(checks, secrets),
        "summary": redacted(args.summary, secrets),
        "addressedSequence": args.addressed_sequence,
    }, key, state["token"])
    safe_print(data, secrets)


def nonnegative(value):
    result = int(value)
    if result < 0:
        raise argparse.ArgumentTypeError("expected a nonnegative sequence")
    return result


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    init = sub.add_parser("initialize", help="verify the worktree and claim or refresh the run grant")
    for name in ("project", "run-id", "nonce", "repository"):
        init.add_argument("--" + name, required=True)
    init.add_argument("--base-sha", help="preserve the base recorded for this ticket on earlier turns")
    sub.add_parser("updates", help="read ticket updates")
    ack = sub.add_parser("acknowledge", help="acknowledge a ticket update sequence")
    ack.add_argument("sequence", type=nonnegative)
    decide = sub.add_parser("decision", help="send a blocking decision to the orchestrator")
    decide.add_argument("question_id")
    decide.add_argument("question")
    check = sub.add_parser("check", help="run a check and record its exit status and output")
    check.add_argument("argv", nargs=argparse.REMAINDER)
    result = sub.add_parser("result", help="upload the checksummed patch and check evidence")
    result.add_argument("--summary", required=True)
    result.add_argument("--addressed-sequence", required=True, type=nonnegative)
    return parser.parse_args()


def main():
    args = arguments()
    origin = configured_origin()
    key = os.environ.get(SECRET)
    if not valid_token(key):
        raise WorkerError(f"Configure {SECRET} in the trusted Cloud environment.")
    root = Path(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n")))
    git_dir = Path(os.fsdecode(git("rev-parse", "--absolute-git-dir", cwd=root).rstrip(b"\n")))
    state_root = git_dir / "rakazo-worker"
    state_root.mkdir(mode=0o700, exist_ok=True)
    path = state_root / "binding.json"
    with (state_root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(path.read_text()) if path.exists() else None
        if args.command == "initialize":
            initialize(args, origin, key, root, path, state)
            return 0
        if not state or state.get("origin") != origin or not valid_token(state.get("token")):
            raise WorkerError("Initialize this worktree with the configured Rakazo origin first.")
        token = state["token"]
        secrets = (key, token)
        if args.command == "check":
            return record_check(args.argv, root, state_root, secrets)
        if args.command == "result":
            upload(args, root, state_root, state, origin, key, secrets)
        elif args.command == "updates":
            show_updates(origin, key, token, secrets)
        elif args.command == "acknowledge":
            safe_print(request(origin, "ack", {"sequence": args.sequence}, key, token), secrets)
        elif args.command == "decision":
            safe_print(request(origin, "decision", {
                "questionId": redacted(args.question_id, secrets),
                "question": redacted(args.question, secrets),
            }, key, token), secrets)
        return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except WorkerError as error:
        print(f"Rakazo worker: {error}", file=sys.stderr)
        sys.exit(1)
    except (ValueError, OSError, KeyError):
        print("Rakazo worker: could not read or write local worker state.", file=sys.stderr)
        sys.exit(1)
