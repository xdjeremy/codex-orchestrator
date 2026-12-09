# Rakazo Codex orchestrator

Install the orchestrator once beside self-hosted Rakazo with zero projects. On your own computer, use ChatGPT to configure a Codex Cloud environment for each repository and branch. In Rakazo, connect the saved environment ID to a project and give its engineering lead the project MCP connection. Each ticket starts a fresh Cloud thread. Questions, corrections and review feedback return to that thread.

**No GitHub App, PEM or personal access token is required on the VPS.** For a private repository, grant the saved environment access in ChatGPT. The orchestrator records the commit that Cloud opens for each ticket.

**Release status.** This checkout is ready for the first disposable-project trial. It implements planning, Cloud dispatch, callback authentication, questions, steering, notifications, and patch review. A code approval records the exact reviewed revision and digest. The GitHub draft-PR publisher and merge poller are pending the first successful hosted round trip. A code prerequisite stays blocked at approval. An accepted investigation can release its dependents today. Use the acceptance procedure below before onboarding a production board.

**Start here.** [Install a release on the VPS](#first-install-on-the-vps), [connect a project from Rakazo](#connect-a-project-from-rakazo), [run one disposable ticket in Rakazo](#prompt-for-rakazo-to-run-the-first-live-test), or [update an installed release](#update-an-installed-release).

## How it works

| Component | Owns |
| --- | --- |
| Rakazo lead | Creates tickets in Rakazo, agrees outcomes and acceptance checks, approves the plan, answers within its authority, asks humans for product decisions, and reviews evidence. |
| Private MCP API | Authenticates a lead against the project in the URL. Exposes an owner-only onboarding endpoint and seven project-scoped lead tools using the official Streamable HTTP SDK and Rakazo-compatible handshake. |
| Worker | Claims ready tickets under database locks, starts a thread in the saved environment or resumes the ticket’s thread, and sends signed Rakazo notifications. |
| Hosted agent | Checks the repository, clean starting checkout and pstack pin. Reports its starting commit in the authenticated claim, captures checks, and returns a patch against that commit. |
| PostgreSQL and artifact volume | Preserve leases, Cloud IDs, input sequences, decisions, result metadata, checks, approval receipts, and notification deliveries. Store exact patch bytes by project and SHA-256 on disk. |

The scheduler dispatches automatically after a lead approves the plan. A project can run independent tickets in parallel up to its limit. Dependencies form an acyclic graph. A completed Cloud turn, a review approval, and a merged PR are distinct events. The lead can see the durable state even when its own chat has ended.

```text
Rakazo owner ── private Docker network ──► orchestrator-api:8080/owner/mcp
Rakazo lead ── private Docker network ──► orchestrator-api:8080/mcp/<project>
                                              │
                                 PostgreSQL + patch volume
                                              │
                                    orchestrator-worker ──► Codex Cloud
                                              │                   │
                                    signed Rakazo webhook         │
                                                                  ▼
existing Rakazo HTTPS host /orchestrator/worker/v1/* ──► callback listener :8787
```

**No new hostname or DNS record is needed.** Port 8080 stays unpublished. A host reverse proxy reaches the callback listener at 127.0.0.1:8787. A container proxy can use its own private bridge. The public callback listener has no MCP route. Repository checks run in Cloud. The VPS runs the orchestration services.

## First install on the VPS

SSH into the Linux VPS running Rakazo. The supported installer uses rootful Docker Engine, Docker Compose v2.20 or newer, Python 3.8+, OpenSSL, curl and the standard Linux checksum utilities. Use a host administrator account with sudo. The release supports Linux AMD64 and ARM64. The VPS downloads prebuilt images. The same private Docker network and existing Rakazo HTTPS address serve every project.

Have your existing Rakazo HTTPS address and the ChatGPT account you will use for Codex device login. For example, if you open `https://rakazo.example.com/spaces/team` in your browser, enter `https://rakazo.example.com` as the origin. If your Rakazo UI uses a custom HTTPS port, include it in the installer’s origin. For Cloud callbacks, expose the worker path on standard HTTPS port 443 on your existing hostname. Codex substitutes the callback network secret on port 443. You can install before choosing a repository or saving a Cloud environment. [Codex network secrets](https://learn.chatgpt.com/docs/environments/cloud-environments#configure-environment-variables-and-network-secrets)

### 1. Install a release over SSH

Download the launcher from the exact release, check its SHA-256, then run it. This example installs v0.3.0. Run the block in a shell with `set -e` so a failed check stops installation. For a reverse proxy running in Docker, change `--proxy host` to `--proxy container` before the first run. [GitHub releases](https://github.com/xdjeremy/codex-orchestrator/releases)

```sh
(
  set -eu
  version=v0.3.0
  base="https://github.com/xdjeremy/codex-orchestrator/releases/download/$version"
  work=$(mktemp -d)
  cd "$work"
  curl -fsSLO "$base/rakazo-orch"
  curl -fsSLO "$base/SHA256SUMS"
  awk '$2 == "rakazo-orch" { print }' SHA256SUMS > launcher.sha256
  sha256sum --check launcher.sha256
  sudo install -m 0755 rakazo-orch /usr/local/bin/rakazo-orch
  sudo rakazo-orch install "$version" --proxy host
)
```

Enter the Rakazo HTTPS origin when prompted. For Codex device login, open the displayed URL on your own computer and enter the code there. The installer creates database credentials and onboarding keys and starts both services with an empty project list. Save the displayed SHA-256 public-key fingerprint independently of chat. Keep the owner bearer token at `/opt/rakazo-orchestrator/secrets/api/_onboarding/owner-token` private. You will enter it once in Rakazo's owner integration. The worker includes Codex CLI 0.175.0. If a GHCR pull returns `denied`, authenticate Docker as the same operator using a GitHub account with package read access, or ask the maintainer to make both image packages public. [GitHub Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

```sh
sudo rakazo-orch status
sudo rakazo-orch compose run --rm --no-deps orchestrator-worker codex login status
```

Check that the API, worker, and database are healthy. The installer stores project configuration and credentials in `/opt/rakazo-orchestrator`, and the active release under `/opt/rakazo-orchestrator/current`. Docker volumes hold PostgreSQL, patches and Codex login. The installer checks ownership before using an existing Compose deployment. An older source-based installation should use its existing recovery instructions and an isolated restore rehearsal before moving data into a managed deployment.

### 2. Connect the existing Rakazo proxy and private network

On a host-based Caddy proxy, merge the worker handler from `/opt/rakazo-orchestrator/current/deploy/Caddyfile.host.example` into your existing Rakazo site before its catch-all. Its upstream is `127.0.0.1:8787`. For a Docker proxy, attach **only the proxy service** to the installer's external network `orchestrator-callback-proxy` and use `deploy/Caddyfile.container.example`. Its upstream is `orchestrator-callback:8787`. For either proxy, forward only `/orchestrator/worker/v1/*`, strip `X-Orchestrator-Project-Key` from other upstream requests on that hostname, preserve existing route/auth behavior and omit callback bodies and credentials from logs. Validate and reload the proxy.

From your existing Rakazo checkout, include the release's network overlay with your usual Compose files. This example uses Rakazo's image-based deployment. Keep any other production overlays in their existing order.

```sh
sudo docker compose --env-file .env -f docker-compose.images.yml \
  -f /opt/rakazo-orchestrator/current/deploy/rakazo.network.yaml up -d api worker
```

The overlay enables `MCP_ALLOW_PRIVATE_ENDPOINT=true` on the Rakazo API and worker and joins both to `orchestrator-rakazo`. If they use an outbound HTTP proxy, add `orchestrator-api` to `NO_PROXY`. From outside the VPS, a POST without credentials to `https://YOUR-RAKAZO-HOST/orchestrator/worker/v1/updates` should return 401. The public callback listener has no route to the private MCP tools. [Rakazo integration policy](https://github.com/elie222/rakazo/blob/v0.22.0/docs/self-host-integrations.md#mcp-servers)

### Pair the owner connection once

Choose an existing private admin bot or create one in a Space accessible only to the installation owner. This ordinary Rakazo bot can register projects for the whole installation. Each engineering lead manages tickets for its own project. Set the integration's **Available in** to that Space. In its MCP settings, enter `http://orchestrator-api:8080/owner/mcp`. Use the owner token from the installer in Rakazo's **bearer token** field, select **Verify and add**, then **Use in this bot**. Anyone able to direct this bot can authorize projects. Give each engineering lead its own project connection in the next step. Both endpoints are private. [Rakazo integration settings](https://github.com/elie222/rakazo/blob/v0.22.0/docs/integrations.md#choose-which-bots-use-what)

Save the public-key fingerprint directly from the installer. On compatible Rakazo clients, the owner's `prepare_project` tool displays the pairing form in chat. If your client does not render the form, use the same form on your **workstation**. Download `pair-project.html` and `SHA256SUMS` from the same release, verify it, then open the local HTML file in your browser. [Download v0.3.0 assets](https://github.com/xdjeremy/codex-orchestrator/releases/tag/v0.3.0)

```sh
version=v0.3.0
base="https://github.com/xdjeremy/codex-orchestrator/releases/download/$version"
curl -fSLo pair-project.html "$base/pair-project.html" &&
curl -fSLo SHA256SUMS "$base/SHA256SUMS" &&
awk '$2 == "pair-project.html" { print }' SHA256SUMS | shasum -a 256 -c -
```

## Connect a project from Rakazo

Repeat this section for each project. Connecting a second project takes effect while the first project’s tickets are running. The project stores the expected GitHub repository name and the ID of an environment you have already saved in ChatGPT.

1. **Prepare the existing Cloud environment on your own computer.** In ChatGPT, select the repository and branch for this project, confirm Cloud has access, and copy the saved environment ID. Use one dedicated environment per project. Allow HTTPS POST to the existing Rakazo hostname and set `RAKAZO_WORKER_ORIGIN` to its port-443 origin, for example `https://rakazo.example.com`. You will enter the callback secret in ChatGPT during step 3. [Cloud environment settings](https://learn.chatgpt.com/docs/environments/cloud-environments)
2. **Put the worker kit on the branch Cloud checks out, then connect it in Rakazo.** Use the [worker-kit commands below](#install-or-update-the-target-repositorys-worker-kit). Review the diff, integrate the pstack role settings from this release’s `AGENTS.md` with the target repo’s instructions, and commit and push or merge the kit into that branch. Confirm the saved environment will use the updated checkout. The helper installs [michael-denyer/pstack-claude v0.9.180](https://github.com/michael-denyer/pstack-claude/releases/tag/v0.9.180). Create the engineering lead in Rakazo, enable its webhook routine, and save its URL and signing secret privately. Send this prompt to the **owner bot** with the example values replaced. [Rakazo webhook routines](https://github.com/elie222/rakazo/blob/v0.22.0/docs/routines.md#webhook)

   ```text
   Connect project smoke-demo to octo-team/disposable-repo and its saved
   Cloud environment env_example. Use concurrency 1. The lead routine is
   https://rakazo.example.com/api/v1/bots/example-lead/webhook.
   Call prepare_project to open the pairing form. If I need the offline
   form, give me the public pairing JSON exactly as returned.
   Wait for my sealed packet. Submit it with complete_project_pairing, then
   call get_project_setup and confirm the project is active with the expected
   repository and saved environment ID. I manage the environment in ChatGPT.
   ```

3. **Pair the credentials.** Open **Pair a Rakazo project** in the owner's tool result. If the fields are empty or you're using the offline form, paste in the public `pairing` JSON. Check the project, repo, environment and webhook, enter your saved installation fingerprint and the lead routine's signing secret, then generate credentials. Save the generated **lead token** and **worker key** in your password manager. Set the worker key as the HTTP network secret `RAKAZO_WORKER_SECRET` for the Rakazo hostname in that project's Cloud environment. Give only the **sealed packet** to the owner bot. The form encrypts it for your installation. If clipboard access is blocked, use the form's Show button and copy the field manually. Keep the token, worker key, and signing secret out of chat.
4. **Confirm the saved binding.** The owner calls `get_project_setup`. The state moves from `awaiting_credentials` to `active` when pairing completes. Check the repository name and environment ID before submitting the sealed packet. An active project is ready for dispatch. The first ticket tests Cloud access, the checkout, pstack and callbacks. An owner can discard an unfinished registration with `discard_pending_project` and its current challenge. Active bindings are immutable.
5. **Assign the lead connection.** In Rakazo, add `http://orchestrator-api:8080/mcp/smoke-demo` with the project's lead token. Select **Verify and add → Use in this bot** and choose that project's engineering lead. Paste the [first-message trial prompt](#prompt-for-rakazo-to-run-the-first-live-test) into its chat. Use a distinct lead, slug, Cloud environment, and credential pair for the next project.

### Install or update the target repository’s worker kit

Run on your own computer with a local checkout of the target repo on the branch your Cloud environment uses. The helper fetches the pinned pstack release and writes into that checkout. Review the resulting diff using your normal Git workflow, then push or merge it to the remote branch.

```sh
git clone --branch v0.3.0 --depth 1 https://github.com/xdjeremy/codex-orchestrator.git
cd codex-orchestrator
scripts/install-worker-kit.sh /path/to/target-repo
git -C /path/to/target-repo status --short
```

## First live test with a sandboxed Rakazo lead

### VPS operator prompt

Send this once to your host administrator or an authorized Codex CLI session with SSH access.

```text
Install https://github.com/xdjeremy/codex-orchestrator v0.3.0 beside my
self-hosted Rakazo using “First install on the VPS”. Start with zero projects.
Use the existing Rakazo HTTPS hostname and the private Docker network. Route
only worker callbacks through the public proxy. Verify service health and
give me the private owner MCP URL, the location of its token, and the trusted
installation fingerprint via our administrator channel. I will configure the
environment and repository access in ChatGPT on my computer, then connect
that saved environment and the engineering lead through Rakazo.
```

### Connect the lead in Rakazo

Finish the [owner onboarding and project assignment](#connect-a-project-from-rakazo) first. The sandboxed lead can manage tickets through its private MCP connection while the VPS operator keeps shell access and deployment credentials. The lead's trial uses one disposable board ticket and ends with the corrected patch in review.

### Prompt for Rakazo to run the first live test

Replace `<disposable-project>` with the Rakazo project name you connected. Paste the **whole block as the first message** to its new engineering lead. For future chats and webhook wake-ups, also save the role and tool list above “First assignment” in the bot's standing instructions. The assignment itself runs once.

```text
You are the engineering lead for <disposable-project> in Rakazo. You own this
project's board, plan, engineering decisions, and code review. Turn each
request into tickets small enough to review separately. Give each ticket an
outcome, acceptance checks, and any dependencies. You authorize the plan.
The orchestrator starts eligible tickets automatically. A Codex Cloud worker
edits and tests the code in a dedicated thread for each ticket. I have
already configured the repository and branch in the ChatGPT Cloud environment.
Use the project connection the owner assigned. If Cloud setup needs attention,
tell me what to fix in ChatGPT.

Use Rakazo's native board and chat tools to create and update tickets, post
progress, and ask the requester about product decisions. Answer routine
engineering questions within the agreed scope. The installation owner pairs
projects through Rakazo. If the project connection is missing, tell me to
have the owner finish onboarding and assign this lead its project tools.
Keep the enrollment packet, owner tools, and credentials with the owner.
The VPS operator handles deployment and uncertain Cloud launches.

Your project has seven orchestrator MCP tools:
- list_work reads the plan revision and scheduled tickets.
- get_work reads one ticket's state, Cloud thread, questions, and input history.
- approve_plan submits the complete ticket plan against its current revision.
- change_schedule pauses, resumes, cancels, or reprioritizes a ticket.
- send_ticket_input relays an answer or correction to the existing ticket thread.
- get_review_evidence retrieves the exact patch, its revision and SHA-256, and checks.
- record_review requests changes or approves the exact revision and SHA-256.

First assignment: run one disposable ticket through review.

1. Confirm the current Rakazo board is <disposable-project> and empty. Check
   that the board tools and the seven MCP tools above are available. Call
   list_work with {} and expect revision 0 and no tickets. If a tool is missing,
   the project is unclear, or work already exists, tell me what you found and
   wait before creating anything.
2. Create one native board ticket to add smoke-note.txt. In the ticket, tell
   the worker to ask the requester which sentence to write before editing,
   apply any follow-up wording, and capture a check that prints the file.
   Call approve_plan with the real board ticket ID, current plan revision,
   a code deliverable, those acceptance checks, and no dependencies.
3. When a webhook wakes you, call get_work. When the ticket is in attention
   with awaiting_input, ask me the worker's question even if you could guess
   the wording. Give me the ticket ID and Cloud thread UUID, then wait for my
   answer. Record the starting commit from get_work after the hosted worker
claims the ticket. If dispatch is uncertain, alert the VPS operator and keep
the ticket.
4. When I reply, call get_work and confirm the UUID matches. Relay my
   answer with send_ticket_input using the open question ID and current input
   sequence. Send my follow-up correction as a separate input on that ticket
   with the refreshed sequence and no question ID. This also applies if the
   first patch has already reached review.
5. Inspect the corrected patch and checks with get_review_evidence. Verify
   that both lines match my messages and the check shows the file contents.
   Leave this trial in review for me. Report the ticket link or ID, UUID
   before and after steering, acknowledged input sequence, original Cloud base
   commit, artifact revision, SHA-256, and the check output. Confirm that the
   corrected patch names the expected repository and uses the same base commit.
```

When the lead relays the worker’s question, answer the lead with `Rakazo received the answer.` Then send a separate message asking it to append `Correction received.` as the second line.

To check onboarding without downtime, leave the first ticket waiting for your answer while the owner connects a second disposable project. Run the trial there with its own lead, then answer the first ticket. Verify the original thread UUID and that each lead can retrieve only its own patch.

## Update an installed release

To upgrade a managed v0.1.0 or v0.2.0 installation, first update the kit on each branch used by a saved Cloud environment. From the v0.3.0 checkout run `scripts/install-worker-kit.sh /path/to/target-repo`, review the changes, and push or merge them into that branch. The helper recognizes unmodified earlier release files and preserves local customizations by stopping for review. The updated kit also accepts the existing release’s pinned-base command. Newly launched v0.3.0 tickets require the updated kit to report their checkout. Then run on the VPS:

```sh
sudo rakazo-orch update v0.3.0
sudo rakazo-orch status
```

Existing owner and lead connections, ticket threads, stored bases and reviewed patches carry forward. A paired v0.2.0 registration that was waiting for a GitHub check becomes active. Unpaired registrations still need their sealed packet. Legacy file-configured projects retain their bindings. On a first upgrade from v0.1.0, save the new installation fingerprint and pair the owner connection. Keep the old credentials in your protected rollback backup. The v0.3.0 runtime does not read the old GitHub App profile or PEM. A software upgrade drains and restarts services. Future project pairings take effect online.

The updater verifies the release archive checksum, pulls the selected API and worker images by digest, and pauses new dispatch. It allows active turns and notification deliveries to settle. The stopped API and worker give it a consistent database and patch backup under `/opt/rakazo-orchestrator/backups/`. It runs pending migrations, recreates the application containers, checks both are healthy, and resumes dispatch. Tags with changes to the worker kit produce a notice to review each target repo. A PostgreSQL service change needs a release-specific database migration.

If draining times out, the current release still serves callbacks. Investigate any uncertain Cloud launch, then rerun the **same command**. During an update or restart you can use `sudo rakazo-orch cancel-update` while still draining. After backup begins, the operation records its phase and can resume from that phase. If candidate startup fails, keep the matching backup and rerun after correcting the failure. Use the [recovery procedure](#operations-and-recovery) for a schema rollback. Back up the installation secrets directory and Codex login separately in encrypted storage. The database backup includes managed bindings, credential hashes and encrypted webhook secrets. Restoring those secrets requires the matching installation data key.

**Release a modification.** Develop and test changes in this repository. Push the reviewed commit, then push a new stable `vX.Y.Z` tag. GitHub Actions builds and publishes versioned API and worker images to GHCR and attaches the launcher, release bundle and checksums to the GitHub release. On the first release, set both image packages to Public to allow anonymous pulls. Each VPS operator chooses when to install that version. [Release workflow](.github/workflows/release.yml)

## Lead and worker contracts

Give the engineering lead these instructions in Rakazo:

1. Create and update tickets using the native Rakazo board. Keep each code ticket small enough for one diff review. Identify blockers and the evidence required to accept the result. Linked GitHub issues can supply context. Use the Rakazo ticket ID as the execution key.
2. Read `list_work`, then call `approve_plan` with the current plan revision and the complete desired ticket set. Priority 1 is highest. Return eligible and waiting tickets to the requester.
3. On a wake-up, call `get_work`. Make routine engineering decisions within delegated authority. For a product or scope decision, ask the requester in Rakazo, then relay the answer with `send_ticket_input`, the question ID, and the latest input sequence. Use the same tool without a question ID for steering.
4. Inspect the exact bytes and checks with `get_review_evidence`. Request changes or approve the exact revision and digest with `record_review`. A later correction or different artifact requires another review. In this release the ticket then stays approved.

| Lead tool | Required information or result |
| --- | --- |
| `approve_plan` | `requestId`, current `revision` (initially 0), and tickets with `id`, `title`, `description`, `acceptance`, `deliverable`, `priority`, and `dependsOn`. Rejects unknown dependencies and cycles atomically. |
| `list_work`, `get_work` | Project summary, or `ticketId` for that ticket's execution state, stored thread ID, questions, recent updates and acknowledged sequence. |
| `change_schedule` | `ticketId`, current ticket `revision`, `requestId`, and `action`. Use `pause`, `resume`, `cancel`, or `prioritize` with `priority` 1–4. Pausing a queued ticket controls future dispatch. |
| `send_ticket_input` | `ticketId`, `requestId`, previous `sequence`, `text`, optional `questionId`. The resulting update has the next sequence. Track receipt through `acknowledgedSequence`. |
| `get_review_evidence` | `ticketId`, optional artifact `revision`, byte `offset` and `limit`. Returns verification output, digest, patch page in text and Base64, and `nextOffset`. Base64 pages preserve the exact bytes. |
| `record_review` | `ticketId`, `requestId`, artifact `revision`, `sha256`, `decision` equal to `approve` or `request_changes`, plus `feedback` for requested changes. |

Retry a mutation using the same request ID and arguments. A changed payload with that ID is rejected. Read the latest revision before submitting a new change. The callback listener supports only POST `claim`, `decision`, `updates`, `ack`, and `result` under the worker prefix. Acknowledging an update reports receipt. Submitting a result records which sequence the changes actually address. The API rechecks that sequence when the turn finishes.

## Verify the installation

**Local regression suite.** Use Node 24+, Python 3, Git and a dedicated disposable PostgreSQL database. The suite applies migrations, creates temporary projects, and drives actual MCP and callback listeners on loopback. Cloud execution and external providers are fixtures in this suite.

```sh
npm ci
PG_TEST_URL=postgresql://tester:localonly@127.0.0.1:5432/disposable scripts/local-smoke.sh
```

**Zero-project Docker test.** From a development checkout on a Linux Docker host, run `sudo python3 test/release_lifecycle.py`. It supplies only the HTTPS origin at install, uses simulated Codex transport with disposable Git checkouts and a real API, worker and PostgreSQL, and fails on a VPS request to GitHub. It onboards a second repo while the first ticket runs, compares the container IDs and start times, and checks the two resulting patches through authenticated MCP. The release workflow also runs this test.

**Extended two-ticket test for a development checkout.** The smoke CLI below uses the source checkout, its development Compose configuration, project settings and credentials. For a release installation use the one-ticket lead prompt above. Use a disposable project, two existing board tickets, an enabled webhook routine, and a second project with its own lead for the isolation check. Adapt the IDs in `deploy/smoke/plan.json` to match the board. The first is a code change that asks for the desired wording. The second verifies the merged note. Save observed Cloud UUIDs, return events and artifact digests privately under `smoke-evidence/`.

```sh
export SMOKE_PROJECT=example-project
smoke() {
  docker compose -f compose.yaml -f deploy/compose.smoke.yaml --profile smoke run --rm --no-deps smoke "$@"
}
docker compose -f compose.yaml -f deploy/compose.smoke.yaml --profile smoke build smoke
smoke inspect
smoke plan --apply example-project --request-id trial-plan-1 --revision 0 --plan-file /examples/plan.json
smoke inspect --ticket SMOKE-1
```

1. Verify exactly one UUID is persisted for SMOKE-1. The Cloud agent must pass checkout and pstack initialization and its question must wake the correct lead. Record the actual question ID. Once this turn has ended waiting for input, run the blocked check below, restart the worker, and repeat it with the same UUID. This tests a safe restart between turns.
2. Relay the answer through the lead or the example command below. Send the follow-up while the turn is running. Use the actual sequence in each call. Confirm the same thread acknowledges the update and the second ticket still has no thread.
3. Retrieve the full artifact, inspect the check output and patch, and record the revision and digest. Confirm new evidence incorporates the correction. Supply the inspected digest prefix and revision when approving. Repeat with an incorrect token from the second lead and verify the first project's data stays inaccessible.
4. The initial hosted milestone passes when the real lead can inspect the corrected patch and check output from the hosted agent through the existing Rakazo hostname. The final release additionally requires one draft PR matching those bytes, a human merge, and SMOKE-2 starting exactly once in a fresh thread on a base containing the merge. Publication and merge detection are pending in this checkout. Keep the code dependency blocked until that implementation passes. To exercise automatic dependency release independently today, use an investigation as the prerequisite in a separate disposable project.

```sh
smoke verify --ticket SMOKE-1 --dependent SMOKE-2 --thread "$FIRST_THREAD" --gate blocked
docker compose restart orchestrator-worker
smoke verify --ticket SMOKE-1 --dependent SMOKE-2 --thread "$FIRST_THREAD" --gate blocked
smoke answer --apply example-project --ticket SMOKE-1 --request-id answer-1 --sequence 0 \
  --question-id "$QUESTION_ID" --text-file /examples/answer.txt
smoke input --apply example-project --ticket SMOKE-1 --request-id correction-1 --sequence 1 --text-file /examples/correction.txt
smoke evidence --ticket SMOKE-1 --patch-file /evidence/SMOKE-1.patch
smoke review --apply example-project --ticket SMOKE-1 --request-id review-1 \
  --revision "$REVIEW_REVISION" --sha-prefix "$REVIEWED_SHA_PREFIX" --decision approve
```

From outside the VPS, requesting the worker updates route without credentials should return 401. The public callback listener must return 404 for `/mcp/<project>`. On the shared hostname that path may reach the normal Rakazo site, so verify with an actual MCP handshake that no lead tools are listed. A missing or invalid worker key, token, or project grant must never yield another run's instructions.

## Operations and recovery

For a managed installation, use `sudo rakazo-orch compose` wherever a command below starts with `docker compose`. This selects the installed files, credentials, volumes and saved proxy overlay. For a source checkout, use its normal Compose files.

- **Health and backlog.** Use `docker compose ps`, `docker compose logs --since 30m orchestrator-api orchestrator-worker`, and `docker compose exec -T orchestrator-api node dist/operator.js status example-project`. Status includes queued outbox counts by kind. Log events identify claims, Cloud thread bindings, callback failures and delivery retries. A failed notification is leased again using its original event ID. Review lead notification settings if the webhook returns an ignored acknowledgement.
- **Codex login.** A ticket reporting `auth_required` needs an account renewal. Run the device login and status commands from first install, then resume the ticket at its current revision. For file-configured legacy projects, rotate lead or worker secrets in their private stores, update the matching integration, and recreate the API. Active managed bindings and their credential pairs are immutable in this release. Preserve their original credentials in your password manager.
- **Interrupted launch.** Before recorded dispatch intent, an expired lease can be claimed again. After intent, a worker exit without confirmation leaves `attention / dispatch_unknown`. Check the Cloud account for the ticket, stored UUID, timestamps and actual outcome. Wait for a still-active turn to finish. If acceptance remains ambiguous, leave the ticket in attention. Only the VPS operator can record the verified outcome. Use `completed`, `failed`, or `not_started` and include the matching original UUID if it exists. Reviewable evidence must already be stored for a completed turn to enter review. Otherwise the lead can explicitly resume after reconciliation.
- **Hosted runtime limits.** A run grant defaults to one hour. Use ticket-sized work and checkpoints. If the grant expires before a result, inspect the Cloud turn and resume the existing ticket after it settles. Check output and patch pages are bounded. The maximum submitted patch is 12 MiB. Git binary patches, deletions and intended new non-ignored files are supported.
- **Wrong checkout or missing worker kit.** Check the paired repository and environment ID. On your computer, inspect the saved environment in ChatGPT and confirm the selected branch contains the release’s worker kit and pstack pin. The worker must claim the ticket with its actual starting commit before its patch can reach review. Use `get_work` to inspect the thread and current state before resuming.

Example operator reconciliation, using the actual revision from `get_work`. Replace the sample outcome and detail with the observed facts.

```sh
docker compose exec -T orchestrator-api node dist/operator.js reconcile example-project - <<'JSON'
{"requestId":"ops-recovery-1","ticketId":"SMOKE-1","revision":1,"outcome":"not_started","detail":"Operator verified the launch was rejected before Cloud created a thread."}
JSON
```

**Backup.** Pause ready tickets, let active turns settle, then stop the worker and API to obtain a consistent database/artifact pair. Protect backups as project source code. From the deployment checkout on a host using the default Compose project name:

```sh
umask 077
mkdir -p backups
docker compose stop orchestrator-worker orchestrator-api
docker compose exec -T db pg_dump -U postgres -d orchestrator -Fc > backups/state.dump
docker compose run --rm --no-deps -T --entrypoint tar orchestrator-api \
  -C /var/lib/orchestrator/artifacts -cf - . > backups/artifacts.tar
docker compose start orchestrator-api orchestrator-worker
```

Keep a separate encrypted copy of the project configuration, credentials, deployment overrides, and image or Git revision. Treat the Codex login volume as a credential, or reauthenticate on restore. For restore, use an isolated fresh Compose project with empty volumes, original bindings, and the same image version. Start `db` alone, wait for healthy, then run:

```sh
docker compose exec -T db pg_restore --exit-on-error -U orchestrator -d orchestrator < backups/state.dump
docker compose run --rm --no-deps -T --entrypoint tar orchestrator-api \
  -C /var/lib/orchestrator/artifacts -xf - < backups/artifacts.tar
docker compose run --rm migrate
```

Inspect ticket state and a saved artifact before starting a restored worker. Keep only one deployment dispatching for each production project. For managed upgrades use `rakazo-orch update`. Verify the private connection, callback isolation, and pending attention states. For rollback, stop the upgraded services and restore the matching pre-upgrade database and artifacts with the previous image revision. Managed pre-upgrade backups contain `VERSION`, `state.dump` and `artifacts.tar`; they capture the database with maintenance enabled. Restore on a separate Docker host or isolated project using the previous release bundle and matching credentials. Confirm the old worker is stopped, reconcile any Cloud work accepted since the snapshot, and only then run `node dist/operator.js maintenance off` in the restored API container to reopen dispatch.

## After the hosted trial

Use the code ticket from the trial to finish and verify publication. The existing approval records the artifact revision and digest. Publication still requires the following changes.

1. Queue publication durably on code approval, claim that entry, reload the exact approved bytes, validate the SHA-256 and pinned base, and publish the resulting tree without executing repository code on the VPS.
2. Reuse one ticket branch and one draft PR. Recover a lost GitHub response by looking up the existing branch and PR before retrying. A changed patch needs fresh lead approval. A mismatched PR head or base needs lead attention.
3. Poll the linked PR. Record merge only for the reviewed head on the configured base. A closed, unmerged PR leaves dependent tickets waiting. A human performs the merge.
4. Run the two-ticket acceptance across a worker restart, including a simulated interruption after GitHub creates the PR. Confirm the same PR is reused and the dependent gets one distinct Cloud thread. Record the hosted evidence and release revision for the operator taking over the repository.

## Implementation references

The service follows Symphony's recurring dispatch and reconciliation pattern. This repository owns the Rakazo-specific policies for ticket size, exact-patch review, dependency completion, and project isolation. [OpenAI Symphony specification](https://github.com/openai/symphony/blob/main/SPEC.md)

The API and transport live in `src/api.ts`, scheduling and durable transitions in `src/engine.ts`, the worker loop in `src/worker.ts`, and the pinned CLI adapter in `src/cloud.ts`. Rakazo webhook delivery is in `src/notify.ts` and project pairing is in `src/registry.ts`. DDL lives in `migrations/`. Use `worker-kit/WORKFLOW.md` for the Cloud agent contract. [MCP SDK legacy compatibility](https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients)
