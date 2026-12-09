# Rakazo Codex orchestrator

Run one orchestrator beside self-hosted Rakazo. Give each project a lead bot, a project-scoped MCP credential, a GitHub repository, and a published Codex Cloud environment. Each Rakazo ticket gets its own Cloud thread. Answers, corrections, and review feedback return to that same thread.

**Release status.** This checkout is ready for the first disposable-project trial. It implements planning, Cloud dispatch, callback authentication, questions, steering, notifications, and patch review. A code approval records the exact reviewed revision and digest. The GitHub draft-PR publisher and merge poller are pending the first successful hosted round trip. A code prerequisite stays blocked at approval. An accepted investigation can release its dependents today. Use the acceptance procedure below before onboarding a production board.

## How it works

| Component | Owns |
| --- | --- |
| Rakazo lead | Creates tickets in Rakazo, agrees outcomes and acceptance checks, approves the plan, answers within its authority, asks humans for product decisions, and reviews evidence. |
| Private MCP API | Authenticates a lead against the project in the URL. Exposes seven tools using the official Streamable HTTP SDK and Rakazo-compatible handshake. |
| Worker | Claims ready tickets under database locks, pins GitHub's default branch commit, starts or resumes the bound Cloud thread, and sends signed Rakazo notifications. |
| Hosted agent | Validates its checkout and pstack pin, applies changes in Cloud, captures checks, and returns a patch against the pinned commit. |
| PostgreSQL and artifact volume | Preserve leases, Cloud IDs, input sequences, decisions, result metadata, checks, approval receipts, and notification deliveries. Store exact patch bytes by project and SHA-256 on disk. |

The scheduler dispatches automatically after a lead approves the plan. A project can run independent tickets in parallel up to its limit. Dependencies form an acyclic graph. A completed Cloud turn, a review approval, and a merged PR are distinct events. The lead can see the durable state even when its own chat has ended.

```text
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

## First live test with a sandboxed Rakazo lead

Use an SSH session for installation and the Rakazo lead chat for the ticket. The operator configures the private MCP connection once. When the lead calls a tool, Rakazo's backend sends the authenticated request over the shared Docker network. The lead needs its board tools and the assigned MCP tools. SSH keys, Docker access and deployment secrets stay with the operator. [Rakazo private endpoints](https://github.com/elie222/rakazo/blob/v0.22.0/docs/self-host-integrations.md#mcp-servers) · [Rakazo tool assignment](https://github.com/elie222/rakazo/blob/v0.22.0/docs/integrations.md#choose-which-bots-use-what)

### VPS operator prompt

Send this to a host administrator or paste it into a Codex CLI session on the VPS or a workstation with authorized SSH access.

```text
Deploy https://github.com/xdjeremy/codex-orchestrator beside my existing
self-hosted Rakazo, following “First install on the VPS” in its README.
Use an empty disposable Rakazo project, a separate disposable GitHub repo,
and that repo's published Codex Cloud environment. Use the existing HTTPS
hostname. Preserve Rakazo's routes, keep MCP port 8080 private, and route
only the worker callback prefix to the orchestrator.

Set up the pinned worker kit and pstack in the target repo, Cloud HTTP
secret, GitHub App, signed lead webhook, database, and worker Codex login.
Put Rakazo's API and worker on the shared network using the supplied overlay.
Check service health and the callback route. Report the deployed commit,
project slug, and private MCP URL. Ask me to complete any account login
or admin UI step that needs my access. Keep secret values out of chat.

During the trial I will tell you when the ticket is waiting for input.
At that point restart only orchestrator-worker, confirm it is healthy,
and tell me when the lead can continue.
```

### Connect the lead in Rakazo

In the disposable lead's chat, open **Integrations**, add an MCP server, and enter `http://orchestrator-api:8080/mcp/<project>` using the actual project slug. Enter the project bearer token in the authentication field, select **Verify and add**, then **Use in this bot**. Ask the lead to call `list_work`. Its successful response with a plan revision and an empty ticket list proves this bot can reach its project before a Cloud job starts. If verification fails, check the project URL and bearer token, then the shared network and private endpoint setting on Rakazo's API and worker. If verification succeeds but the tool is missing in chat, check the selected bot and Space.

### Prompt for Rakazo to run the first live test

Paste this into the connected lead's chat after the read-only check succeeds. It uses one board ticket. The separate smoke CLI's `plan` and `verify` commands exercise two tickets.

```text
Run one live trial using your Rakazo board and the connected orchestrator
tools. Call list_work and confirm this is the empty disposable project.
Create one board ticket to add smoke-note.txt. Require the hosted agent to
ask which sentence to write before editing, then check the final file.
Call approve_plan with the real ticket ID, current revision, code deliverable,
and no dependencies. Let the orchestrator launch it.

When the webhook wakes you and get_work shows attention / awaiting_input,
tell me the question, ticket ID and Cloud thread UUID. Wait for my restart confirmation
and answer. Recheck the UUID and relay my answer with send_ticket_input using
the actual question ID. Relay my follow-up correction separately using the
current input sequence. If a patch is already in review, send the correction
before approval. If dispatch is uncertain, report it to the VPS operator.

Use get_review_evidence to inspect the corrected patch and check output.
Leave the ticket in review. Report the ticket link or ID, Cloud UUID before
and after restart, acknowledged sequence, artifact revision and SHA-256,
and the check that shows both lines.
```

Once the operator confirms the restart, answer the lead with `Rakazo received the answer.` Then send a separate message asking it to append `Correction received.` as the second line.

## First install on the VPS

Prerequisites are Docker with Compose, access to the existing Rakazo reverse proxy, a ChatGPT account authorized for the target Codex Cloud environment, and a disposable GitHub repository. These examples use Rakazo v0.22.0, Codex CLI 0.175.0, and pstack v0.9.180. The worker image installs its own CLI. [Rakazo integrations](https://github.com/elie222/rakazo/blob/v0.22.0/docs/self-host-integrations.md#mcp-servers) · [Codex Cloud CLI flags](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/utils/cli/src/cloud_options.rs)

### 1. Configure one disposable project

From a fresh checkout, prepare the local configuration. Each example secret path belongs to the service that reads it.

```sh
umask 077
cp .env.example .env
cp config/projects.example.json config/projects.json
mkdir -p secrets/api/example-project secrets/worker/example-project smoke-evidence
openssl rand -hex 32 > secrets/api/example-project/lead-token
openssl rand -hex 32 > secrets/api/example-project/worker-key
```

Set the two password fields in `.env` to separate outputs of `openssl rand -hex 32`. The dedicated PostgreSQL database is `orchestrator`. Migrations and application connections use the `orchestrator` role. The bootstrap administrator is used inside the database container. The example password format is URL-safe.

Edit the example entry in `config/projects.json`. Keep `id` stable. Set the actual GitHub `owner/repo`, default branch, published Cloud environment ID, maximum concurrent tickets, GitHub App and installation IDs, and the lead bot's HTTPS webhook URL. The database binds the project ID to that repository, branch, and environment. To onboard a second project, add a second entry and create separate credential directories and a distinct lead bot. One deployment and database serve both.

| File | Contents |
| --- | --- |
| `secrets/api/<id>/lead-token` | Bearer token for this lead's MCP connection. |
| `secrets/api/<id>/worker-key` | Value of the Cloud environment's project-specific HTTP secret. |
| `secrets/worker/<id>/github.pem` | Private PEM key for the installed GitHub App. Grant repository Metadata read and Contents read for the initial trial. Limit installation access to the intended repositories. |
| `secrets/worker/<id>/webhook-secret` | The signing secret issued by the Rakazo lead's webhook routine. |

Create the webhook routine on the engineering lead in Rakazo, enable it, and copy its actual URL and signing secret. The expected URL looks like `https://rakazo.example.com/api/v1/bots/<botId>/webhook`. The worker signs the event ID, Unix timestamp, and raw JSON bytes. An ignored event remains queued for retry. The worker can notify after the original MCP call has finished. [Rakazo webhook routines](https://github.com/elie222/rakazo/blob/v0.22.0/docs/routines.md#webhook)

Linux containers run as UID/GID 1000. Make the secret directories and files accessible to this UID (directories 0700, files 0600). Make `config/projects.json` readable to UID 1000 and the smoke evidence directory writable by it. Keep the configuration, credentials, evidence and backups outside version control. Store the downloaded GitHub PEM intact.

### 2. Prepare the target repository and Cloud environment

Run the installer on a checkout of the **target project**. It verifies the upstream release commit, installs the pinned skill directories under `.agents/skills/`, and copies the helper, workflow, license and provenance under `.rakazo/`. It checks for conflicting local files before copying. Integrate the pstack role values in this repository's `AGENTS.md` with the target project's existing instructions, then review and commit the worker kit to the target's default branch. Save or rebuild the Cloud environment against that repository. [pstack release](https://github.com/michael-denyer/pstack-claude/releases/tag/v0.9.180)

```sh
scripts/install-worker-kit.sh /path/to/disposable-project
```

Enable agent internet access to the existing Rakazo HTTPS host on port 443, including POST. Configure `RAKAZO_WORKER_ORIGIN=https://rakazo.example.com` as an environment variable. Configure **HTTP network secret** `RAKAZO_WORKER_SECRET` with the value in `worker-key` and allow it only on this hostname. The worker uses the placeholder provided by Cloud and sends it in `X-Orchestrator-Project-Key`. Cloud substitutes the secret at the allowed origin. Python 3.8+ and Git must be available. [Codex Cloud environments and network secrets](https://learn.chatgpt.com/docs/environments/cloud-environments#configure-environment-variables-and-network-secrets)

Each turn claims a short-lived, project- and run-bound grant using a single-use nonce. The helper checks the GitHub remote, HEAD, pinned skills and initial working tree before editing. A resumed turn checks the original base and ticket binding and can retain edits. The worker uses the stored UUID on resume. If the hosted checkout has drifted, the turn reports attention for inspection.

### 3. Start the services and connect the existing proxy

```sh
docker network create --internal orchestrator-rakazo
docker compose build
docker compose run --rm --no-deps orchestrator-worker codex login --device-auth
docker compose run --rm --no-deps orchestrator-worker codex login status
docker compose up -d
docker compose ps -a
docker compose logs migrate
```

Enable device-code authentication for the account if required, then complete the CLI's browser prompt. Login state lives in the worker-only `codex-auth` volume. The migration service runs before both services on startup. To apply migrations explicitly on an existing instance, run `docker compose run --rm migrate`. A successful migration exits with code 0.

For a host-based Caddy proxy, merge the worker path handler from `deploy/Caddyfile.host.example` into the **existing Rakazo site** before its catch-all. Preserve your current upstream targets and existing API/web routing. Strip `X-Orchestrator-Project-Key` from every other upstream on the same hostname. Leave the normal Rakazo Authorization handling intact. Treat callback headers and bodies as credentials in access logs and traces.

For a containerized proxy, create the external network `docker network create --internal orchestrator-callback-proxy`. Add the network to your proxy service's Compose configuration, and start the orchestrator using `docker compose -f compose.yaml -f deploy/compose.callback-proxy.yaml up -d`. The upstream in `deploy/Caddyfile.container.example` is `orchestrator-callback:8787`. Use the same Compose overlays on later updates. Reload the existing proxy after validating its configuration.

### 4. Connect the Rakazo lead

From the Rakazo checkout, use your normal Compose file and add the supplied network overlay. The example assumes the image-based deployment. If Rakazo has other overlays, include them in the same order you normally use.

```sh
docker compose --env-file .env -f docker-compose.images.yml \
  -f /absolute/path/to/codex-orchestrator/deploy/rakazo.network.yaml up -d api worker
```

This enables `MCP_ALLOW_PRIVATE_ENDPOINT=true` on both Rakazo services and connects them to the private orchestrator network. This is a deployment-wide Rakazo setting for this trusted installation. If these services use an outbound HTTP proxy, include `orchestrator-api` in `NO_PROXY`.

In Rakazo's MCP integrations, enter `http://orchestrator-api:8080/mcp/example-project` and configure the project's bearer token. Select **Verify and add → Use in this bot** and choose that project's lead. Repeat with the other project's slug and token for its own lead. In the lead's instructions, give it these responsibilities:

1. Create and update tickets using the native Rakazo board. Keep each code ticket small enough for one diff review. Identify blockers and the evidence required to accept the result. Linked GitHub issues can supply context. Use the Rakazo ticket ID as the execution key.
2. Read `list_work`, then call `approve_plan` with the current plan revision and the complete desired ticket set. Priority 1 is highest. Return eligible and waiting tickets to the requester.
3. On a wake-up, call `get_work`. Make routine engineering decisions within delegated authority. For a product or scope decision, ask the requester in Rakazo, then relay the answer with `send_ticket_input`, the question ID, and the latest input sequence. Use the same tool without a question ID for steering.
4. Inspect the exact bytes and checks with `get_review_evidence`. Request changes or approve the exact revision and digest with `record_review`. A later correction or different artifact requires another review. In this release the ticket then stays approved.

## Lead and worker contracts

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

**Hosted acceptance.** Use a disposable project, two existing board tickets, an enabled webhook routine, and a second project with its own lead for the isolation check. Adapt the IDs in `deploy/smoke/plan.json` to match the board. The first is a code change that asks for the desired wording. The second verifies the merged note. Save observed Cloud UUIDs, return events and artifact digests privately under `smoke-evidence/`.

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

- **Health and backlog.** Use `docker compose ps`, `docker compose logs --since 30m orchestrator-api orchestrator-worker`, and `docker compose exec -T orchestrator-api node dist/operator.js status example-project`. Status includes queued outbox counts by kind. Log events identify claims, Cloud thread bindings, callback failures and delivery retries. A failed notification is leased again using its original event ID. Review lead notification settings if the webhook returns an ignored acknowledgement.
- **Codex login.** A ticket reporting `auth_required` needs an account renewal. Run the device login and status commands from first install, then resume the ticket at its current revision. Rotate lead or worker secrets in the respective private stores, update the matching Rakazo or Cloud configuration and recreate the API. Keep the signing secret in sync with its Rakazo routine.
- **Interrupted launch.** Before recorded dispatch intent, an expired lease can be claimed again. After intent, a worker exit without confirmation leaves `attention / dispatch_unknown`. Check the Cloud account for the ticket, stored UUID, timestamps and actual outcome. Wait for a still-active turn to finish. If acceptance remains ambiguous, leave the ticket in attention. Only the VPS operator can record the verified outcome. Use `completed`, `failed`, or `not_started` and include the matching original UUID if it exists. Reviewable evidence must already be stored for a completed turn to enter review. Otherwise the lead can explicitly resume after reconciliation.
- **Hosted runtime limits.** A run grant defaults to one hour. Use ticket-sized work and checkpoints. If the grant expires before a result, inspect the Cloud turn and resume the existing ticket after it settles. Check output and patch pages are bounded. The maximum submitted patch is 12 MiB. Git binary patches, deletions and intended new non-ignored files are supported.
- **GitHub permissions.** The initial trial reads the configured default branch using repository-scoped installation tokens. The planned publisher will need Contents write and Pull requests write on selected repositories and a protected base branch requiring human merge. Keep these write permissions disabled for the initial trial.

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

Inspect ticket state and a saved artifact before starting a restored worker. Keep only one deployment dispatching for each production project. For an upgrade, drain, back up, record the current revision, build the new images, apply migrations and bring up the services. Verify the private connection, callback isolation, and pending attention states. For rollback, stop the upgraded services and restore the matching pre-upgrade database and artifacts with the previous image revision. Restart dispatch after checking Cloud for work accepted since the backup.

## After the hosted trial

Use the code ticket from the trial to finish and verify publication. The existing approval records the artifact revision and digest. Publication still requires the following changes.

1. Queue publication durably on code approval, claim that entry, reload the exact approved bytes, validate the SHA-256 and pinned base, and publish the resulting tree without executing repository code on the VPS.
2. Reuse one ticket branch and one draft PR. Recover a lost GitHub response by looking up the existing branch and PR before retrying. A changed patch needs fresh lead approval. A mismatched PR head or base needs lead attention.
3. Poll the linked PR. Record merge only for the reviewed head on the configured base. A closed, unmerged PR leaves dependent tickets waiting. A human performs the merge.
4. Run the two-ticket acceptance across a worker restart, including a simulated interruption after GitHub creates the PR. Confirm the same PR is reused and the dependent gets one distinct Cloud thread. Record the hosted evidence and release revision for the operator taking over the repository.

## Implementation references

The service follows Symphony's recurring dispatch and reconciliation pattern. This repository owns the Rakazo-specific policies for ticket size, exact-patch review, dependency completion, and project isolation. [OpenAI Symphony specification](https://github.com/openai/symphony/blob/main/SPEC.md)

The API and transport live in `src/api.ts`, scheduling and durable transitions in `src/engine.ts`, the worker loop in `src/worker.ts`, and the pinned CLI adapter in `src/cloud.ts`. Provider integrations are in `src/github.ts` and `src/notify.ts`. DDL lives in `migrations/`. Use `worker-kit/WORKFLOW.md` for the Cloud agent contract. [MCP SDK legacy compatibility](https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients)
