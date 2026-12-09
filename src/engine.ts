import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { transaction } from './db.js'
import {
  callbackSchemas, checkoutSchema, leadToolSchemas, projectBindingSchema, projectSchema, reconcileDispatchSchema, threadIdSchema,
  type CallbackOperation, type Claim, type ClaimIdentity, type Job, type OutboxItem,
  type ProjectBinding, type ProjectState, type Settled, type StoredResult, type StoredTicket, type Ticket,
} from './domain.js'

export { callbackSchemas, leadToolSchemas, reconcileDispatchSchema } from './domain.js'
export type { CallbackOperation, Claim, ClaimIdentity, OutboxItem, ProjectBinding, ResultEvidence, Settled, Ticket } from './domain.js'

type ClaimOptions = { workerId: string; leaseMs?: number; globalLimit?: number }
type Project = { id: string; maxConcurrent: number }
type Mutation<T> = (state: ProjectState, client: PoolClient, now: Date) => T | Promise<T>

const errorStatus = { not_found: 404, conflict: 409, unauthorized: 401, invalid: 400 }

export class EngineError extends Error {
  readonly status: number
  constructor(public readonly code: 'not_found' | 'conflict' | 'unauthorized' | 'invalid', message: string) {
    super(message)
    this.name = 'EngineError'
    this.status = errorStatus[code]
  }
}

function conflict(message: string): never {
  throw new EngineError('conflict', message)
}

async function maintenanceEnabled(client: PoolClient): Promise<boolean> {
  const { rows } = await client.query('SELECT enabled FROM rakazo_maintenance WHERE singleton FOR SHARE')
  return z.boolean().parse(rows[0]?.enabled)
}

function lookup(state: ProjectState, id: string): StoredTicket {
  const ticket = state.tickets.find(ticket => ticket.id === id)
  if (!ticket) throw new EngineError('not_found', 'Ticket does not exist')
  return ticket
}

function visible({ job, uncertainThreadObserved, ...ticket }: StoredTicket): Ticket {
  return {
    ...ticket,
    updates: ticket.updates.slice(-20).map(update => ({ ...update, text: update.text.slice(0, 2_000) })),
    decisions: ticket.decisions.slice(-20).map(decision => ({ ...decision, question: decision.question.slice(0, 2_000) })),
    results: ticket.results.filter(result => result.readyAt).slice(-5)
      .map(result => ({ ...result, summary: result.summary.slice(0, 2_000) })),
  }
}

function digest(data: string): string {
  return createHash('sha256').update(data).digest('hex')
}

function expires(now: Date, ttlMs: number): string {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 86_400_000) {
    throw new EngineError('invalid', 'Lease duration must be between 1 millisecond and 24 hours')
  }
  return new Date(now.getTime() + ttlMs).toISOString()
}

function activeJob(state: ProjectState, claim: ClaimIdentity, now: Date) {
  const ticket = state.tickets.find(ticket => ticket.job?.id === claim.jobId)
  if (!ticket?.job || ticket.job.leaseToken !== claim.leaseToken || Date.parse(ticket.job.expiresAt) <= now.getTime()) {
    conflict('Worker lease is no longer active')
  }
  return { ticket, job: ticket.job }
}

function currentSequence(ticket: StoredTicket): number {
  return ticket.updates.at(-1)?.sequence ?? 0
}

function canRun(state: ProjectState, ticket: StoredTicket): boolean {
  return ticket.status === 'queued' && ticket.dependsOn.every(id => {
    const dependency = lookup(state, id)
    return dependency.status === 'merged' || (dependency.deliverable === 'investigation' && dependency.status === 'approved')
  })
}

function waitingForInput(ticket: StoredTicket): boolean {
  return ticket.decisions.some(decision => !ticket.updates.some(update => update.questionId === decision.questionId))
}

function markReviewable(ticket: StoredTicket, runId: string, now: Date): StoredResult | undefined {
  const result = ticket.results.at(-1)
  if (!ticket.threadId || result?.runId !== runId ||
    result.addressedSequence !== currentSequence(ticket) || waitingForInput(ticket)) return
  result.readyAt = now.toISOString()
  return result
}

function enqueue(
  state: ProjectState, ticket: StoredTicket, kind: OutboxItem['kind'], detail: string, now: Date,
): void {
  state.outbox.push({ id: randomUUID(), ticketId: ticket.id, revision: ticket.revision, kind, detail, createdAt: now.toISOString() })
}

function evidence(ticket: StoredTicket, revision: number | undefined): StoredResult {
  const result = ticket.results.findLast(result => result.readyAt && (revision === undefined || result.revision === revision))
  if (!result) throw new EngineError('not_found', 'No review evidence exists for this revision')
  return result
}

type PlanInput = z.infer<typeof leadToolSchemas.approve_plan>
type PlanTicket = PlanInput['tickets'][number]

function validatePlan(tickets: PlanTicket[]): void {
  const definitions = new Map(tickets.map(ticket => [ticket.id, ticket]))
  if (definitions.size !== tickets.length) throw new EngineError('invalid', 'Ticket IDs must be unique')
  const visiting = new Set<string>()
  const visited = new Set<string>()
  function visit(id: string): void {
    if (visiting.has(id)) throw new EngineError('invalid', 'The plan contains a dependency cycle')
    if (visited.has(id)) return
    const ticket = definitions.get(id)
    if (!ticket) throw new EngineError('invalid', 'A dependency points to a ticket outside the plan')
    if (new Set(ticket.dependsOn).size !== ticket.dependsOn.length) {
      throw new EngineError('invalid', 'A ticket contains duplicate dependencies')
    }
    visiting.add(id)
    for (const dependency of ticket.dependsOn) visit(dependency)
    visiting.delete(id)
    visited.add(id)
  }
  for (const ticket of tickets) visit(ticket.id)
}

export class Engine {
  constructor(private readonly pool: Pool) {}

  async maintenance(action: 'on' | 'off' | 'status') {
    return transaction(this.pool, async client => {
      if (action !== 'status') {
        await client.query('UPDATE rakazo_maintenance SET enabled = $1 WHERE singleton', [action === 'on'])
      }
      const enabled = await maintenanceEnabled(client)
      const { rows } = await client.query<{jobs: number; uncertain: number; deliveries: number}>(`
        SELECT count(*) FILTER (WHERE ticket ? 'job')::int AS jobs,
               count(*) FILTER (WHERE ticket ? 'uncertainRunId')::int AS uncertain,
               (SELECT count(*)::int FROM rakazo_projects, jsonb_array_elements(state->'outbox') AS item
                WHERE NOT item ? 'doneAt' AND (item->>'expiresAt')::timestamptz > now()) AS deliveries
        FROM rakazo_projects, jsonb_array_elements(state->'tickets') AS ticket`)
      const { jobs, uncertain, deliveries } = rows[0]
      return { enabled, busy: jobs + uncertain + deliveries, jobs, uncertain, deliveries }
    })
  }

  async registerProject(projectId: string, binding?: ProjectBinding): Promise<void> {
    if (!binding) {
      await this.pool.query('INSERT INTO rakazo_projects (id) VALUES ($1) ON CONFLICT DO NOTHING', [projectId])
      return
    }
    const parsed = projectBindingSchema.parse(binding)
    await transaction(this.pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('rakazo-enrollment'),hashtext($1))", [parsed.cloudEnvironment])
      const managed = await client.query(
        "SELECT 1 FROM rakazo_projects WHERE registration->>'cloudEnvironment'=$1 LIMIT 1", [parsed.cloudEnvironment])
      if (managed.rowCount) conflict('Cloud environment is reserved by a managed registration')
      const { rowCount } = await client.query(
        `INSERT INTO rakazo_projects (id, binding) VALUES ($1, $2)
         ON CONFLICT (id) DO UPDATE SET binding = EXCLUDED.binding
         WHERE rakazo_projects.registration IS NULL AND
               (rakazo_projects.binding IS NULL OR rakazo_projects.binding = EXCLUDED.binding)`,
        [projectId, JSON.stringify(parsed)],
      )
      if (!rowCount) conflict('Project repository, base branch, or Cloud environment differs from its persisted binding')
    })
  }

  async read(projectId: string, ticketId: string): Promise<Ticket> {
    return visible(lookup(await this.readProject(projectId), ticketId))
  }

  async lead(projectId: string, tool: string, args: unknown): Promise<unknown> {
    switch (tool) {
      case 'approve_plan': return this.approvePlan(projectId, leadToolSchemas.approve_plan.parse(args))
      case 'list_work': {
        leadToolSchemas.list_work.parse(args)
        const state = await this.readProject(projectId)
        return {
          revision: state.revision,
          tickets: state.tickets.map(ticket => ({
            id: ticket.id, title: ticket.title, revision: ticket.revision, status: ticket.status, priority: ticket.priority,
            dependsOn: ticket.dependsOn, latestSequence: currentSequence(ticket), attentionKind: ticket.attentionKind,
          })),
        }
      }
      case 'get_work': return this.read(projectId, leadToolSchemas.get_work.parse(args).ticketId)
      case 'change_schedule': return this.changeSchedule(projectId, leadToolSchemas.change_schedule.parse(args))
      case 'send_ticket_input': return this.sendInput(projectId, leadToolSchemas.send_ticket_input.parse(args))
      case 'get_review_evidence': {
        const { ticketId, revision } = leadToolSchemas.get_review_evidence.parse(args)
        const result = evidence(lookup(await this.readProject(projectId), ticketId), revision)
        return { ...result, checks: await this.readChecks(this.pool, projectId, ticketId, result.revision) }
      }
      case 'record_review': return this.recordReview(projectId, leadToolSchemas.record_review.parse(args))
      default: throw new EngineError('not_found', 'Unknown lead tool')
    }
  }

  private async readChecks(client: Pool | PoolClient, projectId: string, ticketId: string, revision: number): Promise<string> {
    const { rows } = await client.query(
      'SELECT checks FROM rakazo_result_checks WHERE project_id = $1 AND ticket_id = $2 AND revision = $3',
      [projectId, ticketId, revision],
    )
    return z.string().parse(rows[0]?.checks)
  }

  private async readProject(projectId: string): Promise<ProjectState> {
    const { rows } = await this.pool.query('SELECT state FROM rakazo_projects WHERE id = $1', [projectId])
    return projectSchema.parse(rows[0]?.state ?? { tickets: [], receipts: [], outbox: [] })
  }

  private async mutate<T>(projectId: string, work: Mutation<T>, global = false): Promise<T> {
    return transaction(this.pool, async client => {
      if (global) await client.query("SELECT pg_advisory_xact_lock(hashtext('rakazo-global-claim'))")
      await client.query('INSERT INTO rakazo_projects (id) VALUES ($1) ON CONFLICT DO NOTHING', [projectId])
      const { rows } = await client.query('SELECT state FROM rakazo_projects WHERE id = $1 FOR UPDATE', [projectId])
      const state = projectSchema.parse(rows[0]?.state)
      const { rows: clock } = await client.query('SELECT clock_timestamp() AS now')
      const now = z.date().parse(clock[0]?.now)
      const result = await work(state, client, now)
      await client.query('UPDATE rakazo_projects SET state = $2 WHERE id = $1', [projectId, JSON.stringify(state)])
      return result
    })
  }

  private async command(
    projectId: string, tool: string, input: {requestId: string},
    work: (state: ProjectState, now: Date, client: PoolClient) => unknown | Promise<unknown>,
  ): Promise<unknown> {
    return this.mutate(projectId, async (state, client, now) => {
      const hash = digest(JSON.stringify({ tool, input }))
      const existing = state.receipts.find(receipt => receipt.requestId === input.requestId)
      if (existing) {
        if (existing.digest !== hash) conflict('Request ID was used with different arguments')
        return existing.response
      }
      const response = z.json().parse(await work(state, now, client))
      state.receipts.push({ requestId: input.requestId, digest: hash, response })
      return response
    })
  }

  private approvePlan(projectId: string, input: PlanInput): Promise<unknown> {
    return this.command(projectId, 'approve_plan', input, state => {
      if (state.revision !== input.revision) conflict('Plan revision has changed')
      validatePlan(input.tickets)
      const oldTickets = new Map(state.tickets.map(ticket => [ticket.id, ticket]))
      const next = input.tickets.map((proposal, position): StoredTicket => {
        const old = oldTickets.get(proposal.id)
        oldTickets.delete(proposal.id)
        if (!old) return { ...proposal, revision: 0, status: 'queued', position, updates: [], acknowledgedSequence: 0, decisions: [], results: [] }
        const unchanged = Object.keys(proposal).every(key =>
          JSON.stringify(Reflect.get(old, key)) === JSON.stringify(Reflect.get(proposal, key)))
        if (unchanged) return old
        if (old.uncertainRunId) conflict('Reconcile the prior Cloud dispatch before redefining this ticket')
        if (old.job || old.threadId || old.results.length || old.status === 'cancelled') {
          conflict('The plan cannot redefine a ticket with execution history')
        }
        return { ...old, ...proposal, revision: old.revision + 1, position }
      })
      for (const old of oldTickets.values()) {
        if (old.uncertainRunId) conflict('Reconcile the prior Cloud dispatch before removing this ticket')
        if (old.job || old.threadId || old.results.length || old.updates.length) {
          conflict('The plan cannot remove a ticket with execution history')
        }
      }
      state.tickets = next
      state.revision++
      return {
        revision: state.revision,
        ticketIds: next.map(ticket => ticket.id),
        eligible: next.filter(ticket => canRun(state, ticket)).map(ticket => ticket.id),
        waiting: next.filter(ticket => ticket.status === 'queued' && !canRun(state, ticket)).map(ticket => ticket.id),
      }
    })
  }

  async claim(project: Project, { workerId, leaseMs = 300_000, globalLimit }: ClaimOptions): Promise<Claim | null> {
    return this.mutate(project.id, async (state, client, now) => {
      for (const ticket of state.tickets) {
        if (!ticket.job || Date.parse(ticket.job.expiresAt) > now.getTime()) continue
        const expiredJob = ticket.job
        delete ticket.job
        if (expiredJob.phase.kind !== 'dispatching') {
          ticket.status = 'queued'
          continue
        }
        ticket.status = 'attention'
        ticket.attentionKind = 'dispatch_unknown'
        ticket.uncertainRunId = expiredJob.id
        ticket.uncertainThreadObserved = expiredJob.observedThread ?? false
        ticket.detail = 'The worker lease expired after dispatch intent was recorded. Confirm the Cloud run outcome.'
        enqueue(state, ticket, 'attention', ticket.detail, now)
      }

      if (await maintenanceEnabled(client)) return null
      if (state.tickets.filter(ticket => ticket.job).length >= project.maxConcurrent) return null
      if (globalLimit !== undefined) {
        const { rows } = await client.query(
          "SELECT count(*)::int AS active FROM rakazo_projects p CROSS JOIN LATERAL jsonb_array_elements(p.state->'tickets') AS t(ticket) WHERE p.id <> $1 AND (t.ticket->'job'->>'expiresAt')::timestamptz > $2",
          [project.id, now],
        )
        if (z.number().parse(rows[0]?.active) + state.tickets.filter(ticket => ticket.job).length >= globalLimit) {
          return null
        }
      }
      const ticket = state.tickets
        .filter(ticket => canRun(state, ticket))
        .sort((left, right) => left.priority - right.priority || left.position - right.position)[0]
      if (!ticket) return null
      const job: Job = {
        id: randomUUID(), leaseToken: randomUUID(), workerId,
        startedSequence: currentSequence(ticket),
        acknowledgedSequence: ticket.results.at(-1)?.addressedSequence ?? 0,
        expiresAt: expires(now, leaseMs), phase: { kind: 'claimed' },
      }
      ticket.job = job
      ticket.status = 'running'
      delete ticket.detail
      delete ticket.attentionKind
      return { projectId: project.id, ticket: visible(ticket), jobId: job.id, leaseToken: job.leaseToken, expiresAt: job.expiresAt }
    }, true)
  }

  async renewClaim(claim: ClaimIdentity, leaseMs = 300_000): Promise<string> {
    return this.mutate(claim.projectId, (state, _client, now) => {
      const { job } = activeJob(state, claim, now)
      job.expiresAt = expires(now, leaseMs)
      return job.expiresAt
    })
  }

  async recordPrepared(claim: ClaimIdentity): Promise<void> {
    await this.mutate(claim.projectId, (state, _client, now) => {
      const { job } = activeJob(state, claim, now)
      if (job.phase.kind === 'claimed') job.phase = { kind: 'prepared' }
    })
  }

  async beginDispatch(claim: ClaimIdentity): Promise<boolean> {
    return this.mutate(claim.projectId, async (state, client, now) => {
      const { ticket, job } = activeJob(state, claim, now)
      if (job.phase.kind !== 'prepared') conflict('Dispatch can start once for a prepared run')
      if (await maintenanceEnabled(client)) {
        delete ticket.job
        ticket.status = 'queued'
        return false
      }
      job.phase = { kind: 'dispatching' }
      return true
    })
  }

  async recordThread(claim: ClaimIdentity, { threadId }: {threadId: string}): Promise<void> {
    const canonicalThreadId = threadIdSchema.parse(threadId)
    await this.mutate(claim.projectId, async (state, client, now) => {
      const { ticket, job } = activeJob(state, claim, now)
      if (job.phase.kind !== 'dispatching') conflict('No Cloud run was dispatched')
      await this.bindThread(client, claim.projectId, ticket, canonicalThreadId)
      job.observedThread = true
    })
  }

  private async bindThread(client: PoolClient, projectId: string, ticket: StoredTicket, threadId: string): Promise<void> {
    if (ticket.threadId === threadId) return
    if (ticket.threadId) conflict('This ticket already has a different Cloud thread')
    const { rowCount } = await client.query(
      'INSERT INTO rakazo_cloud_threads (thread_id, project_id, ticket_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [threadId, projectId, ticket.id],
    )
    if (!rowCount) conflict('This Cloud thread is already bound to a ticket')
    ticket.threadId = threadId
  }

  async failClaim(claim: ClaimIdentity, { message }: {message: string}): Promise<void> {
    await this.recordTurnSettled(claim, { outcome: 'failed', detail: message })
  }

  async recordTurnSettled(claim: ClaimIdentity, settled: Settled): Promise<void> {
    await this.mutate(claim.projectId, (state, _client, now) => {
      const { ticket, job } = activeJob(state, claim, now)
      const latest = ticket.results.at(-1)
      delete ticket.job
      ticket.detail = settled.detail.slice(0, 48_000) || settled.outcome
      const reviewable = settled.outcome === 'completed' ? markReviewable(ticket, job.id, now) : undefined
      if (reviewable) {
        ticket.status = 'review'
        enqueue(state, ticket, 'review', reviewable.summary, now)
        return
      }
      if (settled.outcome === 'auth_required') {
        ticket.status = 'auth_required'
        enqueue(state, ticket, 'attention', ticket.detail, now)
        return
      }
      ticket.status = 'attention'
      ticket.attentionKind = 'worker_action'
      if (settled.outcome === 'unknown' || (job.phase.kind === 'dispatching' && !ticket.threadId)) {
        ticket.attentionKind = 'dispatch_unknown'
        ticket.uncertainRunId = job.id
        ticket.uncertainThreadObserved = job.observedThread ?? false
      } else if (settled.outcome === 'completed' || settled.outcome === 'attention') {
        if (waitingForInput(ticket)) {
          ticket.attentionKind = 'awaiting_input'
          ticket.detail = 'Cloud is waiting for answers to its outstanding questions'
        } else if (ticket.threadId && currentSequence(ticket) > (latest?.runId === job.id ? latest.addressedSequence : job.startedSequence)) {
          ticket.status = 'queued'
          delete ticket.attentionKind
          delete ticket.detail
          return
        } else if (settled.outcome === 'completed' && latest?.runId !== job.id) {
          ticket.detail = ticket.baseSha ? 'Cloud completed without an accepted result' :
            'Cloud completed before reporting a checkout. Check the saved environment, current .rakazo worker kit and callback credentials.'
        }
      }
      enqueue(state, ticket, 'attention', ticket.detail, now)
    })
  }

  async issueGrant(claim: ClaimIdentity, { ttlMs = 3_600_000 }: {ttlMs?: number} = {}): Promise<{ nonce: string; expiresAt: string }> {
    return this.mutate(claim.projectId, async (state, client, now) => {
      const { ticket, job } = activeJob(state, claim, now)
      if (job.phase.kind === 'claimed') conflict('Prepare the run before issuing a grant')
      const nonce = randomBytes(32).toString('base64url')
      const expiresAt = expires(now, ttlMs)
      const existing = await client.query('SELECT 1 FROM rakazo_grants WHERE project_id = $1 AND job_id = $2', [claim.projectId, job.id])
      if (existing.rowCount) conflict('This run already has a grant')
      await client.query(
        'INSERT INTO rakazo_grants (nonce_digest, project_id, ticket_id, job_id, lease_token, expires_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [digest(nonce), claim.projectId, ticket.id, job.id, job.leaseToken, expiresAt],
      )
      return { nonce, expiresAt }
    })
  }

  async claimGrant(projectId: string, runId: string, nonce: string, reported?: z.input<typeof checkoutSchema>) {
    const checkout = reported && checkoutSchema.parse(reported)
    return this.mutate(projectId, async (state, client, now) => {
      const { ticket, job } = await this.validGrant(client, state, now, projectId, 'nonce', nonce, checkout?.clientToken)
      if (runId !== job.id) throw new EngineError('unauthorized', 'Grant is invalid or expired')
      if (checkout) {
        const { rows } = await client.query<{repository: string | null}>(
          "SELECT lower(binding->>'repository') AS repository FROM rakazo_projects WHERE id=$1", [projectId])
        if (rows[0]?.repository !== checkout.repository) conflict('Cloud checkout belongs to a different repository')
        if (ticket.baseSha && ticket.baseSha !== checkout.baseSha) conflict('Cloud checkout differs from the pinned ticket base')
        ticket.repository = checkout.repository
        ticket.baseSha = checkout.baseSha
      }
      // A v0.2 helper can resume work with the base already recorded on the ticket.
      if (!ticket.baseSha) conflict('Install the current worker kit so Cloud can report its checkout')
      const token = checkout?.clientToken ?? randomBytes(32).toString('base64url')
      await client.query('UPDATE rakazo_grants SET token_digest = $2 WHERE nonce_digest = $1', [digest(nonce), digest(token)])
      return { token, ticketId: ticket.id, baseSha: ticket.baseSha, deliverable: ticket.deliverable }
    })
  }

  async verifyGrant(projectId: string, token: string): Promise<void> {
    await this.mutate(projectId, async (state, client, now) => {
      await this.validGrant(client, state, now, projectId, 'token', token)
    })
  }

  private async validGrant(client: PoolClient, state: ProjectState, now: Date, projectId: string, kind: 'nonce' | 'token', secret: string, retryToken?: string) {
    const unauthorized = () => new EngineError('unauthorized', 'Grant is invalid or expired')
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw unauthorized()
    const query = kind === 'nonce'
      ? 'SELECT ticket_id, job_id, lease_token FROM rakazo_grants WHERE project_id = $1 AND nonce_digest = $2 AND (token_digest IS NULL OR token_digest = $4) AND expires_at > $3'
      : 'SELECT ticket_id, job_id, lease_token FROM rakazo_grants WHERE project_id = $1 AND token_digest = $2 AND expires_at > $3'
    const params = [projectId, digest(secret), now]
    if (kind === 'nonce') params.push(retryToken ? digest(retryToken) : '')
    const { rows } = await client.query(query, params)
    const grant = z.object({ ticket_id: z.string(), job_id: z.uuid(), lease_token: z.uuid() }).safeParse(rows[0])
    if (!grant.success) throw unauthorized()
    const ticket = state.tickets.find(ticket => ticket.id === grant.data.ticket_id)
    const job = ticket?.job
    if (!ticket || !job || job.id !== grant.data.job_id || job.leaseToken !== grant.data.lease_token ||
      Date.parse(job.expiresAt) <= now.getTime() || job.phase.kind !== 'dispatching') throw unauthorized()
    return { ticket, job }
  }

  async callback(
    projectId: string, token: string, operation: CallbackOperation, input: unknown,
    persistResult?: () => Promise<void>,
  ): Promise<unknown> {
    return this.mutate(projectId, async (state, client, now) => {
      const { ticket, job } = await this.validGrant(client, state, now, projectId, 'token', token)
      const latestSequence = currentSequence(ticket)
      switch (operation) {
        case 'updates': {
          const { afterSequence = job.acknowledgedSequence } = callbackSchemas.updates.parse(input)
          if (afterSequence > latestSequence) conflict('Updates cursor is ahead of the newest input')
          const updates: typeof ticket.updates = []
          let bytes = 0
          for (const update of ticket.updates) {
            if (update.sequence <= afterSequence) continue
            const itemBytes = Buffer.byteLength(JSON.stringify(update)) + 1
            if (updates.length >= 50 || bytes + itemBytes > 512 * 1024) break
            updates.push(update)
            bytes += itemBytes
          }
          const last = updates.at(-1)?.sequence
          return { updates, latestSequence, ...(last !== undefined && last < latestSequence ? { nextSequence: last } : {}) }
        }
        case 'ack': {
          const { sequence } = callbackSchemas.ack.parse(input)
          if (sequence > latestSequence) conflict('Cannot acknowledge an unknown sequence')
          job.acknowledgedSequence = Math.max(job.acknowledgedSequence, sequence)
          ticket.acknowledgedSequence = Math.max(ticket.acknowledgedSequence, sequence)
          return { acknowledgedSequence: job.acknowledgedSequence }
        }
        case 'decision': {
          const decision = callbackSchemas.decision.parse(input)
          const prior = ticket.decisions.find(prior => prior.questionId === decision.questionId)
          if (prior) {
            if (prior.question !== decision.question) conflict('Question ID is already in use')
            return { questionId: prior.questionId }
          }
          if (ticket.decisions.filter(decision => decision.runId === job.id).length >= 20) {
            conflict('The current run has reached its question limit')
          }
          ticket.decisions.push({ ...decision, runId: job.id })
          enqueue(state, ticket, 'decision', decision.question, now)
          return { questionId: decision.questionId }
        }
        case 'result': {
          const { checks, ...result } = callbackSchemas.result.parse(input)
          if (waitingForInput(ticket)) conflict('Result has unanswered questions')
          if (result.bytes === 0 && ticket.deliverable !== 'investigation') {
            throw new EngineError('invalid', 'A code result requires a nonempty patch')
          }
          if (result.baseSha !== ticket.baseSha) conflict('Result base does not match the pinned ticket base')
          if (result.addressedSequence !== latestSequence || job.acknowledgedSequence < latestSequence) {
            conflict('Result has not addressed all current ticket input')
          }
          const prior = ticket.results.find(prior => prior.runId === job.id && prior.addressedSequence === latestSequence)
          if (prior) {
            if (prior.sha256 !== result.sha256 || prior.bytes !== result.bytes || prior.summary !== result.summary ||
              await this.readChecks(client, projectId, ticket.id, prior.revision) !== checks) {
              conflict('A different result already exists for this run and sequence')
            }
            return { ...prior, checks }
          }
          if (persistResult) await persistResult()
          ticket.revision++
          const accepted = { ...result, repository: ticket.repository, revision: ticket.revision, runId: job.id, createdAt: now.toISOString() }
          await client.query(
            'INSERT INTO rakazo_result_checks (project_id, ticket_id, revision, checks) VALUES ($1, $2, $3, $4)',
            [projectId, ticket.id, accepted.revision, checks],
          )
          ticket.results.push(accepted)
          return { ...accepted, checks }
        }
      }
    })
  }

  private changeSchedule(projectId: string, input: z.infer<typeof leadToolSchemas.change_schedule>): Promise<unknown> {
    return this.command(projectId, 'change_schedule', input, state => {
      const ticket = lookup(state, input.ticketId)
      if (ticket.revision !== input.revision) conflict('Ticket revision has changed')
      if (ticket.job) conflict('A run is active on this ticket')
      switch (input.action) {
        case 'prioritize':
          if (ticket.status !== 'queued') conflict('Only queued tickets can be prioritized')
          ticket.priority = input.priority
          break
        case 'pause':
          if (ticket.status !== 'queued') conflict('Only queued tickets can be paused')
          ticket.status = 'paused'
          break
        case 'resume':
          if (!['paused', 'attention', 'auth_required'].includes(ticket.status)) conflict('Ticket cannot be resumed in its current state')
          if (ticket.attentionKind === 'dispatch_unknown') conflict('Confirm the prior Cloud run outcome before resuming this ticket')
          if (waitingForInput(ticket)) conflict('Answer all outstanding questions before resuming this ticket')
          ticket.status = 'queued'
          delete ticket.detail
          delete ticket.attentionKind
          break
        case 'cancel':
          if (ticket.uncertainRunId) conflict('Reconcile the prior Cloud dispatch before cancelling this ticket')
          if (!['queued', 'paused', 'attention', 'auth_required', 'review'].includes(ticket.status)) {
            conflict('Ticket cannot be cancelled in its current state')
          }
          ticket.status = 'cancelled'
          break
      }
      ticket.revision++
      return visible(ticket)
    })
  }

  async reconcileDispatch(projectId: string, args: unknown): Promise<unknown> {
    const input = reconcileDispatchSchema.parse(args)
    return this.command(projectId, 'reconcile_dispatch', input, async (state, now, client) => {
      const ticket = lookup(state, input.ticketId)
      if (ticket.revision !== input.revision) conflict('Ticket revision has changed')
      if (ticket.status !== 'attention' || ticket.attentionKind !== 'dispatch_unknown' || !ticket.uncertainRunId) {
        conflict('Ticket has no unresolved dispatch')
      }
      if (input.outcome === 'not_started') {
        const accepted = await client.query(
          'SELECT 1 FROM rakazo_grants WHERE project_id = $1 AND job_id = $2 AND token_digest IS NOT NULL',
          [projectId, ticket.uncertainRunId],
        )
        if (ticket.uncertainThreadObserved || accepted.rowCount) conflict('This Cloud dispatch has recorded acceptance evidence')
      } else {
        if (input.threadId) await this.bindThread(client, projectId, ticket, input.threadId)
        if (!ticket.threadId) conflict('Record the observed Cloud thread UUID for an accepted turn')
      }
      ticket.detail = input.detail
      ticket.attentionKind = 'worker_action'
      const reviewable = input.outcome === 'completed' ? markReviewable(ticket, ticket.uncertainRunId, now) : undefined
      delete ticket.uncertainRunId
      delete ticket.uncertainThreadObserved
      if (reviewable) {
        ticket.status = 'review'
        delete ticket.attentionKind
        enqueue(state, ticket, 'review', reviewable.summary, now)
      } else {
        if (waitingForInput(ticket)) ticket.attentionKind = 'awaiting_input'
        ticket.revision++
      }
      return visible(ticket)
    })
  }

  private sendInput(projectId: string, input: z.infer<typeof leadToolSchemas.send_ticket_input>): Promise<unknown> {
    return this.command(projectId, 'send_ticket_input', input, state => {
      const ticket = lookup(state, input.ticketId)
      if (currentSequence(ticket) !== input.sequence) conflict('Ticket input sequence has changed')
      if (['approved', 'cancelled', 'publishing', 'published', 'merged'].includes(ticket.status)) {
        conflict('Ticket is no longer accepting input')
      }
      if (input.questionId) {
        if (!ticket.decisions.some(question => question.questionId === input.questionId)) {
          throw new EngineError('not_found', 'Question does not exist')
        }
        if (ticket.updates.some(update => update.questionId === input.questionId)) conflict('Question already has an answer')
      }
      ticket.updates.push({
        sequence: input.sequence + 1, text: input.text,
        ...(input.questionId ? { questionId: input.questionId } : {}),
      })
      if (ticket.status === 'review' || (ticket.status === 'attention' && ticket.attentionKind === 'awaiting_input' &&
        ticket.threadId && !waitingForInput(ticket))) {
        ticket.status = 'queued'
        delete ticket.detail
        delete ticket.attentionKind
      }
      return visible(ticket)
    })
  }

  private recordReview(projectId: string, input: z.infer<typeof leadToolSchemas.record_review>): Promise<unknown> {
    return this.command(projectId, 'record_review', input, (state, now) => {
      const ticket = lookup(state, input.ticketId)
      if (ticket.status !== 'review' || ticket.revision !== input.revision) conflict('Review revision has changed')
      const result = evidence(ticket, input.revision)
      if (result.sha256 !== input.sha256 || result.addressedSequence !== currentSequence(ticket)) {
        conflict('Review no longer matches the current evidence')
      }
      ticket.review = {
        decision: input.decision, revision: input.revision, sha256: input.sha256,
        recordedAt: now.toISOString(), ...(input.feedback ? { feedback: input.feedback } : {}),
      }
      if (input.decision === 'request_changes') {
        if (!input.feedback) throw new EngineError('invalid', 'Review feedback is required to request changes')
        ticket.updates.push({ sequence: currentSequence(ticket) + 1, text: input.feedback })
        ticket.status = 'queued'
      } else {
        ticket.status = 'approved'
      }
      return visible(ticket)
    })
  }

  async leaseOutbox(projectId: string, { leaseMs = 60_000, kinds }: {leaseMs?: number; kinds?: OutboxItem['kind'][]} = {}): Promise<OutboxItem | null> {
    return this.mutate(projectId, async (state, client, now) => {
      if (await maintenanceEnabled(client)) return null
      const item = state.outbox.find(item => !item.doneAt &&
        (!kinds || kinds.includes(item.kind)) &&
        (!item.expiresAt || Date.parse(item.expiresAt) <= now.getTime()))
      if (!item) return null
      item.leaseToken = randomUUID()
      item.expiresAt = expires(now, leaseMs)
      return item
    })
  }

  async completeOutbox(projectId: string, { id, leaseToken }: {id: string; leaseToken: string}): Promise<void> {
    await this.mutate(projectId, (state, _client, now) => {
      const item = state.outbox.find(item => item.id === id)
      if (!item || item.leaseToken !== leaseToken) conflict('Outbox lease no longer belongs to this worker')
      if (item.doneAt) return
      if (!item.expiresAt || Date.parse(item.expiresAt) <= now.getTime()) conflict('Outbox lease has expired')
      item.doneAt = now.toISOString()
    })
  }
}
