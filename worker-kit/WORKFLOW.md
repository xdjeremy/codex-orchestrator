# Rakazo Cloud tickets

The operator’s task and the repository’s AGENTS.md guide the work. Read
`.agents/skills/poteto-mode/worker.md` and its `SKILL.md` before editing.
Use the repository’s pstack role and workflow guidance where it applies.
For this ticket, this workflow overrides pstack’s default question and PR
instructions. Submit blocking questions through the `decision` command.
Keep your work in the checkout and hand off the exact patch or findings
through `result` for review.

The saved Codex Cloud environment needs Python 3.8+, Git, and access to the
Rakazo HTTPS host on port 443. Configure `RAKAZO_WORKER_ORIGIN` as an
environment variable and `RAKAZO_WORKER_SECRET` as an HTTP secret allowed
only on that hostname. The Cloud proxy substitutes the secret for the
placeholder in the authenticated HTTPS request.

1. Run the launch prompt’s initialization command from the checkout.
   On a fresh ticket it verifies the GitHub remote, clean initial worktree,
   and pinned skills, then reports the checkout’s actual HEAD commit to the
   orchestrator. That commit stays the base of every patch on this ticket.
   On a follow-up it verifies the saved base and keeps existing edits.
2. Run `python3 .rakazo/worker.py updates` at the start of each turn and
   before submitting work. Apply the ticket instructions through the
   latest sequence you have addressed. Use
   `python3 .rakazo/worker.py acknowledge <sequence>` to mark an update
   received. Acknowledgment alone does not mark it addressed.
3. For a blocking choice, run
   `python3 .rakazo/worker.py decision <stable-question-id> '<question>'`.
   End the Cloud turn once the request is accepted. When resumed, run
   the new initialization command to refresh this run’s grant, then read
   updates for the answer. Resume preserves existing worktree edits.
4. Use `python3 .rakazo/worker.py check -- <command> [args…]` for relevant
   checks. It records the command line, real exit status, and recent
   output. The command runs without worker API environment variables.
5. Review the deliverable files and run
   `python3 .rakazo/worker.py result --addressed-sequence <sequence> --summary '<summary>'`.
   Use sequence 0 when there are no updates. The result includes check
   evidence and a SHA-256 checksum of the binary-capable Git patch.

The result covers the full change against the ticket’s base, including
deleted, modified, and new non-ignored files, and leaves the regular Git
index intact. Keep credentials and generated scratch files out of the
deliverable. Keep the work in this Cloud checkout and deliver it using
the result command.
