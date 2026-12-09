import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from urllib.error import HTTPError
from urllib.request import Request
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location(
    "worker", Path(__file__).resolve().parents[1] / "worker-kit" / "worker.py",
)
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)


class WorkerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repo = self.root / "worker"
        self.repo.mkdir()
        self.git("init", "-q")
        self.git("config", "user.email", "fixture@example.com")
        self.git("config", "user.name", "Fixture")
        self.git("remote", "add", "origin", "git@github.com:fictional/repo.git")
        self.write(".rakazo/pstack.lock", worker.PSTACK_PIN.encode())
        self.write(".rakazo/worker.py", b"fixture\n")
        self.write(".rakazo/WORKFLOW.md", b"fixture\n")
        self.write(".agents/skills/poteto-mode/SKILL.md", b"fixture\n")
        self.write(".agents/skills/poteto-mode/worker.md", b"fixture\n")
        self.write(".gitignore", b"scratch\n")
        self.write("stage.txt", b"baseline\n")
        self.write("delete.bin", b"\x00\xff\x01")
        self.write("edit.bin", b"\x00\xff\x02")
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")
        self.base = self.git("rev-parse", "HEAD").decode().strip()
        self.owner = "fictional/repo"
        self.origin = "https://orchestrator.example"
        self.key = "local-worker-placeholder"
        self.token = "short-lived-worker-token"
        self.nonce = "bootstrap-fixture-only"
        self.ticket = "ticket-1"
        caller = Path.cwd()
        self.addCleanup(os.chdir, caller)
        os.chdir(self.repo)

    def test_update_pages_use_monotonic_cursors(self):
        responses = [{"nextSequence": 3, "latestSequence": 4}, {"latestSequence": 4}]
        with patch.object(worker, "request", side_effect=responses) as request, contextlib.redirect_stdout(io.StringIO()):
            worker.show_updates(self.origin, self.key, self.token, [])
        self.assertEqual([call.args[2] for call in request.call_args_list], [{}, {"afterSequence": 3}])

    def git(self, *command, cwd=None, input=None):
        return subprocess.run(
            ["git", *command], cwd=cwd or self.repo, input=input, check=True,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        ).stdout

    def write(self, path, data):
        file = self.repo / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(data)

    def claim(self, **override):
        return {
            "token": self.token, "ticketId": self.ticket, "repository": self.owner,
            "baseSha": self.base, "deliverable": "code", **override,
        }

    def initialize(self, nonce=None, run_id="run-1"):
        return self.run_worker(
            "initialize", "--project", "example", "--run-id", run_id,
            "--nonce", nonce or self.nonce, "--repository", self.owner, "--base-sha", self.base,
        )

    def fresh(self):
        return self.run_worker("initialize", "--project", "example", "--run-id", "fresh-run",
                               "--nonce", self.nonce, "--repository", self.owner)

    def test_fresh_claim_reports_checkout_and_retries_after_lost_response(self):
        def reply(origin, route, body, key):
            return self.claim(token=body["clientToken"])
        with patch.object(worker, "request", side_effect=worker.WorkerError("lost response")) as lost:
            with self.assertRaisesRegex(worker.WorkerError, "lost response"):
                self.fresh()
        with patch.object(worker, "request", side_effect=reply) as response:
            status, output = self.fresh()
        self.assertEqual(status, 0)
        claim = response.call_args.args[2]
        self.assertEqual(claim, lost.call_args.args[2])
        self.assertEqual((claim["repository"], claim["baseSha"]), (self.owner, self.base))
        self.assertNotIn(claim["clientToken"], output)
        self.write("continued-work", b"subsequent turn\n")
        self.git("add", "continued-work")
        self.git("commit", "-qm", "work inside Cloud")
        with patch.object(worker, "request", side_effect=reply) as resumed:
            self.initialize(nonce="next", run_id="next")
        self.assertEqual(resumed.call_args.args[2]["baseSha"], self.base)
        self.assertNotEqual(resumed.call_args.args[2]["clientToken"], claim["clientToken"])

    def test_fresh_claim_checks_repository_and_kit_before_contacting_rakazo(self):
        with patch.object(worker, "request") as request:
            self.git("remote", "set-url", "origin", "https://github.com/unexpected/repository")
            with self.assertRaisesRegex(worker.WorkerError, "origin is different"):
                self.fresh()
            self.git("remote", "set-url", "origin", "https://github.com/" + self.owner)
            self.git("rm", ".agents/skills/poteto-mode/SKILL.md")
            self.git("commit", "-qm", "incomplete kit")
            with self.assertRaisesRegex(worker.WorkerError, "missing the pinned"):
                self.fresh()
            request.assert_not_called()

    def run_worker(self, *argv, origin=None):
        output = io.StringIO()
        with patch.dict(os.environ, {worker.ORIGIN: origin or self.origin, worker.SECRET: self.key}):
            with patch.object(sys, "argv", ["worker.py", *argv]), contextlib.redirect_stdout(output):
                status = worker.main()
        return status, output.getvalue()

    def test_binary_patch_uses_worktree_and_keeps_normal_index(self):
        with patch.object(worker, "request", return_value=self.claim()) as request:
            status, output = self.initialize()
        self.assertEqual(status, 0)
        self.assertNotIn(self.token, output)
        self.assertNotIn(self.nonce, output)
        request.assert_called_once_with(self.origin, "claim", {
            "project": "example", "runId": "run-1", "nonce": self.nonce,
        }, self.key)

        self.write("stage.txt", b"staged\n")
        self.git("add", "stage.txt")
        self.write("stage.txt", b"working copy\n")
        self.write("edit.bin", b"\x00\xff\xfe")
        self.write("new file.bin", b"\x00\xfe\x90")
        self.write("scratch", b"untracked ignored\n")
        (self.repo / "delete.bin").unlink()
        index_path = self.repo / ".git/index"
        before = index_path.read_bytes()
        status, output = self.run_worker(
            "check", "--", sys.executable, "-c", "import sys; print('evidence'); sys.exit(7)",
        )
        self.assertEqual(status, 7)
        self.assertIn("exit 7", output)
        with patch.object(worker, "request", return_value={"artifact": "saved"}) as request:
            status, output = self.run_worker(
                "result", "--addressed-sequence", "2", "--summary", "Binary fixtures",
            )
        self.assertEqual(status, 0)
        self.assertEqual(json.loads(output), {"artifact": "saved"})
        origin, route, body, key, token = request.call_args.args
        self.assertEqual((origin, route, key, token), (self.origin, "result", self.key, self.token))
        patch_bytes = base64.b64decode(body["patchBase64"])
        self.assertEqual(body["sha256"], hashlib.sha256(patch_bytes).hexdigest())
        self.assertEqual(body["baseSha"], self.base)
        self.assertEqual(body["addressedSequence"], 2)
        self.assertIn("exit 7\nevidence", body["checks"])
        self.assertIn(b"GIT binary patch", patch_bytes)
        self.assertEqual(index_path.read_bytes(), before)

        replay = self.root / "replay"
        self.git("clone", "-q", str(self.repo), str(replay))
        self.git("apply", "--index", "-", cwd=replay, input=patch_bytes)
        self.assertEqual((replay / "edit.bin").read_bytes(), b"\x00\xff\xfe")
        self.assertEqual((replay / "new file.bin").read_bytes(), b"\x00\xfe\x90")
        self.assertEqual((replay / "stage.txt").read_bytes(), b"working copy\n")
        self.assertFalse((replay / "delete.bin").exists())
        self.assertFalse((replay / "scratch").exists())

    def test_investigation_can_submit_findings_without_a_patch(self):
        with patch.object(worker, "request", return_value=self.claim(deliverable="investigation")):
            self.initialize()
        with patch.object(worker, "request", return_value={}) as request:
            self.run_worker("result", "--addressed-sequence", "0", "--summary", "Findings")
        self.assertEqual(request.call_args.args[2]["patchBase64"], "")
        self.assertEqual(request.call_args.args[2]["sha256"], hashlib.sha256(b"").hexdigest())

    def test_dirty_and_mismatched_claims_cannot_initialize(self):
        self.write("unexpected", b"dirty\n")
        with patch.object(worker, "request") as request:
            with self.assertRaisesRegex(worker.WorkerError, "must be clean"):
                self.initialize()
            request.assert_not_called()
        (self.repo / "unexpected").unlink()
        with patch.object(worker, "request", return_value=self.claim(repository="foreign/repo")):
            with self.assertRaisesRegex(worker.WorkerError, "invalid ticket binding"):
                self.initialize()
        self.assertFalse((self.repo / ".git/rakazo-worker/binding.json").exists())

    def test_refresh_keeps_edits_and_pins_origin_and_ticket(self):
        with patch.object(worker, "request", return_value=self.claim()):
            self.initialize()
        self.write("stage.txt", b"uncommitted result\n")
        with patch.object(worker, "request", return_value=self.claim(ticketId="another-ticket")):
            with self.assertRaisesRegex(worker.WorkerError, "invalid ticket binding"):
                self.initialize()
        with patch.object(worker, "request", return_value=self.claim(token="rotated-token")):
            self.initialize(nonce="rotated-nonce", run_id="run-2")
        self.assertEqual((self.repo / "stage.txt").read_bytes(), b"uncommitted result\n")
        with patch.object(worker, "request", return_value={"updates": [], "latestSequence": 2}) as request:
            with self.assertRaisesRegex(worker.WorkerError, "Initialize this worktree"):
                self.run_worker("updates", origin="https://foreign.example")
            request.assert_not_called()
            self.assertEqual(json.loads(self.run_worker("updates")[1])["latestSequence"], 2)
            request.assert_called_once_with(self.origin, "updates", {}, self.key, "rotated-token")


class TransportTest(unittest.TestCase):
    def test_redirects_refused_without_reissuing_credentials(self):
        initial = Request(
            "https://orchestrator.example/orchestrator/worker/v1/claim", b"{}",
            {"Authorization": "Bearer fake", "X-Orchestrator-Project-Key": "fake"}, method="POST",
        )
        handler = worker.NoRedirect()
        for code in (301, 302, 303, 307, 308):
            with self.subTest(code=code):
                response = io.BytesIO()
                # A returned Request would let urllib make another network call.
                self.assertIsNone(handler.http_error_302(
                    initial, response, code, "Redirect", {"location": "https://foreign.example"},
                ))

    def test_http_failures_are_sanitized(self):
        with patch.object(worker, "build_opener") as build:
            build.return_value.open.side_effect = HTTPError(
                "https://orchestrator.example", 401, "private value", {}, io.BytesIO(b"private value"),
            )
            with self.assertRaisesRegex(worker.WorkerError, "^claim returned HTTP 401.$"):
                worker.request("https://orchestrator.example", "claim", {"nonce": "private value"}, "key")


if __name__ == "__main__":
    unittest.main()
