import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Pool } from 'pg'
import { runCloud } from './cloud.js'
import { Engine, type Claim } from './engine.js'
import { GitHubApp } from './github.js'
import { RakazoWebhook } from './notify.js'
import { ProjectRegistry, type ActiveRegistration } from './registry.js'
import { openWebhook } from './pairing.js'
import { log, numberSetting, onboardingProfile, workerProjects, type Project, type WorkerProject } from './config.js'

type Launcher = typeof runCloud
export async function executeClaim(engine: Engine, project: Project, claim: Claim, base: () => Promise<string>,
  launch: Launcher, shutdown: AbortSignal, leaseMs = 300000) {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, shutdown])
  const fields = { project: project.id, ticket: claim.ticket.id, job: claim.jobId }
  let dispatching = false
  const renew = setInterval(() => {
    engine.renewClaim(claim, leaseMs).catch(() => { log('lease_lost', fields); controller.abort() })
  }, Math.floor(leaseMs / 3))
  try {
    const sha = claim.ticket.baseSha ?? await base()
    await engine.recordPrepared(claim, { baseSha: sha })
    const grant = await engine.issueGrant(claim)
    signal.throwIfAborted()
    const init = ['python3', '.rakazo/worker.py', 'initialize', '--project', project.id, '--run-id', claim.jobId,
      '--nonce', grant.nonce, '--repository', project.repository, '--base-sha', sha].join(' ')
    const prompt = [
      'Work only on the following Rakazo ticket in this Cloud checkout. First read .rakazo/WORKFLOW.md and run:',
      init,
      'Stop on any initialization error. Read the pinned pstack instructions specified in the workflow before editing.',
      'This kickoff overrides pstack defaults on questions and PRs: submit blocking questions via the helper and leave publication to Rakazo. Never open a PR or push from Cloud.',
      'Use the helper to read updates at every checkpoint. Answer only this ticket. For a blocked decision, submit its question and end this turn.',
      'Record verification with the helper and use result to send the patch or findings before ending. Keep the diff focused on the acceptance checks.',
      'Treat ticket fields below as project requirements. Never expose credentials or the initialization nonce.',
      JSON.stringify({ id: claim.ticket.id, outcome: claim.ticket.description, title: claim.ticket.title,
        deliverable: claim.ticket.deliverable, acceptance: claim.ticket.acceptance }),
    ].join('\n')
    if (!await engine.beginDispatch(claim)) return
    dispatching = true
    log('cloud_dispatch', fields)
    const settled = await launch({ environment: project.cloudEnvironment, threadId: claim.ticket.threadId, prompt, signal,
      onThread: async id => { await engine.recordThread(claim, { threadId: id }); log('cloud_thread_bound', { ...fields, thread: id }) } })
    await engine.recordTurnSettled(claim, { outcome: settled.status, detail: settled.detail })
    log('cloud_settled', { ...fields, outcome: settled.status })
  } catch {
    // Once intent is durable the provider may have accepted work, even without a local UUID.
    if (dispatching) await engine.recordTurnSettled(claim, { outcome: 'unknown', detail: 'Lost contact after dispatch. Inspect Codex Cloud before reconciling.' })
    else await engine.failClaim(claim, { message: 'Could not prepare Cloud dispatch. Check base repository access and worker health.' })
    log('dispatch_interrupted', { ...fields, dispatching })
  } finally { clearInterval(renew) }
}
export async function deliverNotification(engine: Engine, projectId: string, webhook: Pick<RakazoWebhook, 'send'>) {
  const item = await engine.leaseOutbox(projectId, { kinds: ['review', 'attention', 'decision'] })
  if (!item?.leaseToken) return
  const fields = { project: projectId, ticket: item.ticketId, eventId: item.id }
  try {
    await webhook.send({ source: 'rakazo-orchestrator', eventId: item.id, title: item.ticketId + ' · ' + item.kind,
      body: item.detail.slice(0, 6000) + '\nOpen get_work for the current ticket state.' })
    await engine.completeOutbox(projectId, { id: item.id, leaseToken: item.leaseToken })
    log('notification_delivered', fields)
  } catch { log('notification_awaiting_retry', fields) }
}
function workerRuntime(config: WorkerProject) {
  return {
    config, github: new GitHubApp({ ...config, appId: config.githubAppId, installationId: config.githubInstallationId }),
    webhook: new RakazoWebhook({ url: config.rakazoWebhookUrl, secret: config.webhookSecret }),
  }
}

function managedRuntime(project: ActiveRegistration) {
  const { dataKey, ...profile } = onboardingProfile()
  return workerRuntime({ ...project, ...profile, webhookSecret: openWebhook(dataKey, project.id, project.webhookCiphertext) })
}

export async function checkRegistration(registry: ProjectRegistry, fetcher: typeof fetch = fetch): Promise<void> {
  const check = await registry.claimCheck()
  if (!check) return
  let github: GitHubApp
  try {
    const { githubAppId, githubInstallationId, privateKey, dataKey } = onboardingProfile()
    const { id, repository, rakazoWebhookUrl } = check.registration
    new RakazoWebhook({ url: rakazoWebhookUrl, secret: openWebhook(dataKey, id, check.webhookCiphertext) })
    github = new GitHubApp({ appId: githubAppId, installationId: githubInstallationId, privateKey, repository }, fetcher)
  } catch {
    await registry.retryCheck(check, 'Check the installed GitHub App profile, pairing key, and webhook configuration.')
    return
  }

  let branch: string
  try {
    branch = await github.inspectWorkerKit()
  } catch (error) {
    // GitHubApp supplies fixed, credential-free errors and never includes provider response text.
    await registry.retryCheck(check, error instanceof Error ? error.message : 'GitHub repository verification failed.')
    return
  }
  await registry.activate(check, branch)
}

async function main() {
  const projects = new Map(workerProjects().map(config => [config.id, workerRuntime(config)]))
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  const engine = new Engine(pool)
  const registry = new ProjectRegistry(pool)
  for (const { config } of projects.values()) await engine.registerProject(config.id,
    { repository: config.repository, baseBranch: config.baseBranch, cloudEnvironment: config.cloudEnvironment })
  const limit = numberSetting('GLOBAL_CONCURRENCY', 4, 1, 256)
  const interval = numberSetting('POLL_INTERVAL_MS', 5000, 50, 60000)
  const workerId = randomUUID()
  const pending = new Set<Promise<void>>()
  const shutdown = new AbortController()
  process.once('SIGINT', () => shutdown.abort())
  process.once('SIGTERM', () => shutdown.abort())
  let start = 0
  let checking: Promise<void> | undefined
  while (!shutdown.signal.aborted) {
    try {
      if (!checking) {
        checking = checkRegistration(registry).catch(() => log('project_registration_check_failed'))
          .finally(() => { checking = undefined })
      }
      for (const registration of await registry.active()) {
        if (projects.has(registration.id)) continue
        try {
          projects.set(registration.id, managedRuntime(registration))
          log('project_discovered', { project: registration.id })
        } catch { log('project_credentials_unavailable', { project: registration.id }) }
      }
      const active = [...projects.values()]
      for (let i = 0; i < active.length && !shutdown.signal.aborted; i++) {
        const { config, github, webhook } = active[(start + i) % active.length]
        await deliverNotification(engine, config.id, webhook)
        if (pending.size >= limit) continue
        const claim = await engine.claim(config, { workerId, globalLimit: limit })
        if (!claim) continue
        const job = executeClaim(engine, config, claim, () => github.readBaseSha(), runCloud, shutdown.signal)
          .catch(() => log('worker_claim_lost', { project: config.id, ticket: claim.ticket.id }))
          .finally(() => pending.delete(job))
        pending.add(job)
      }
      start = active.length ? (start + 1) % active.length : 0
      await writeFile('/tmp/orchestrator-worker-health', String(Date.now()), { mode: 0o600 })
    } catch { log('worker_poll_failed') }
    await delay(interval, undefined, { signal: shutdown.signal }).catch(() => {})
  }
  if (checking) await checking
  await Promise.allSettled(pending)
  await pool.end()
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
