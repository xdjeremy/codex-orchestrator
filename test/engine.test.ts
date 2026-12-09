import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { z } from 'zod'
import { migrate } from '../src/db.js'
import { Engine, EngineError, type Claim } from '../src/engine.js'

const url = process.env.PG_TEST_URL
const baseSha = 'a'.repeat(40)
const checkout = { repository: 'fixture/repo', baseSha }
const sha256 = 'b'.repeat(64)
const item = { id: 'T1', title: 'Implement the feature', description: 'Describe the work', acceptance: ['Verified'] }

const result = {
  baseSha, sha256, checks: 'Tests passed', summary: 'Work completed', addressedSequence: 0, bytes: 42,
}

async function prepare(engine: Engine, claim: Claim) {
  await engine.registerProject(claim.projectId, { repository: checkout.repository, cloudEnvironment: claim.projectId })
  await engine.recordPrepared(claim)
  const { nonce } = await engine.issueGrant(claim)
  await engine.beginDispatch(claim)
  await engine.recordThread(claim, { threadId: claim.ticket.threadId ?? randomUUID() })
  return nonce
}

test('only an authenticated Cloud checkout establishes the ticket base and exact retries survive a lost response', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const project = { id: randomUUID(), maxConcurrent: 1 }
  try {
    await migrate(pool)
    await engine.lead(project.id, 'approve_plan', { requestId: 'plan', revision: 0, tickets: [item] })
    const claim = await engine.claim(project, { workerId: 'launcher' })
    assert.ok(claim)
    const nonce = await prepare(engine, claim)
    const report = { ...checkout, clientToken: 'q'.repeat(43) }
    const accept = (body?: typeof report) => engine.claimGrant(project.id, claim.jobId, nonce, body)
    await assert.rejects(accept(), /worker kit/)
    await assert.rejects(accept({ ...report, repository: 'other/repo' }), /different repository/)
    await assert.rejects(engine.claimGrant(project.id, randomUUID(), nonce, report), /invalid or expired/)
    assert.equal((await engine.read(project.id, item.id)).baseSha, undefined)
    const claims = [report, { ...report, baseSha: 'f'.repeat(40) }]
    const attempts = await Promise.allSettled(claims.map(accept))
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1)
    const pinned = claims[attempts.findIndex(r => r.status === 'fulfilled')]
    const restored = new Engine(pool)
    const retry = await restored.claimGrant(project.id, claim.jobId, nonce, pinned)
    assert.equal(retry.token, report.clientToken)
    assert.equal(retry.baseSha, pinned.baseSha)
    const ticket = await restored.read(project.id, item.id)
    assert.equal(ticket.repository, checkout.repository)
    assert.equal(ticket.baseSha, pinned.baseSha)
    await assert.rejects(accept({ ...pinned, clientToken: 'r'.repeat(43) }), /invalid or expired/)
    await assert.rejects(accept(), /invalid or expired/)
    await engine.recordTurnSettled(claim, { outcome: 'completed', detail: 'Fixture finished' })
    await assert.rejects(accept(pinned), /invalid or expired/)
  } finally {
    await pool.query('DELETE FROM rakazo_projects WHERE id = $1', [project.id])
    await pool.end()
  }
})

test('maintenance drains Cloud turns and delivery leases, then resumes the waiting ticket on its thread', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const project = { id: randomUUID(), maxConcurrent: 1 }
  const other = { id: randomUUID(), maxConcurrent: 1 }
  try {
    await migrate(pool)
    for (const { id } of [project, other]) {
      await engine.lead(id, 'approve_plan', { requestId: 'plan', revision: 0, tickets: [item] })
    }
    const claim = await engine.claim(project, { workerId: 'sender' })
    const pending = await engine.claim(other, { workerId: 'preparing' })
    assert.ok(claim && pending)
    const grant = await engine.claimGrant(project.id, claim.jobId, await prepare(engine, claim), checkout)
    await engine.recordPrepared(pending)
    await engine.callback(project.id, grant.token, 'decision', { questionId: 'q', question: 'What sentence?' })
    const delivery = await engine.leaseOutbox(project.id)
    assert.ok(delivery?.leaseToken)
    assert.deepEqual(await engine.maintenance('on'), { enabled: true, busy: 3, jobs: 2, uncertain: 0, deliveries: 1 })
    assert.equal(await engine.beginDispatch(pending), false)
    assert.equal((await engine.read(other.id, 'T1')).status, 'queued')

    const restarted = new Engine(pool)
    assert.equal(await restarted.claim(other, { workerId: 'other-worker' }), null)
    assert.equal((await restarted.maintenance('status')).busy, 2)
    await restarted.completeOutbox(project.id, { id: delivery.id, leaseToken: delivery.leaseToken })
    await restarted.recordTurnSettled(claim, { outcome: 'attention', detail: 'Waiting for an answer' })
    const waiting = await restarted.read(project.id, 'T1')
    assert.equal(waiting.attentionKind, 'awaiting_input')
    assert.ok(waiting.threadId)
    assert.deepEqual(await restarted.maintenance('on'), { enabled: true, busy: 0, jobs: 0, uncertain: 0, deliveries: 0 })
    assert.equal(await restarted.leaseOutbox(project.id), null)
    await restarted.lead(project.id, 'send_ticket_input', {
      requestId: 'relay', ticketId: 'T1', sequence: 0, questionId: 'q', text: 'Confirmed',
    })
    assert.equal(await restarted.claim(project, { workerId: 'candidate' }), null)
    await restarted.maintenance('off')
    assert.ok(await restarted.leaseOutbox(project.id))
    const resumed = await restarted.claim(project, { workerId: 'candidate' })
    assert.ok(resumed)
    assert.equal(resumed.ticket.threadId, waiting.threadId)
    assert.equal(await restarted.claim(project, { workerId: 'duplicate' }), null)
  } finally {
    await engine.maintenance('off')
    await pool.query('DELETE FROM rakazo_projects WHERE id = ANY($1)', [[project.id, other.id]])
    await pool.end()
  }
})

test('maintenance observes lost dispatch until the operator reconciles it', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const project = { id: randomUUID(), maxConcurrent: 1 }
  try {
    await migrate(pool)
    await engine.lead(project.id, 'approve_plan', { requestId: 'plan', revision: 0, tickets: [item] })
    const claim = await engine.claim(project, { workerId: 'old-worker' })
    assert.ok(claim)
    await engine.recordPrepared(claim)
    assert.equal(await engine.beginDispatch(claim), true)
    await engine.maintenance('on')
    await engine.renewClaim(claim, 30)
    await pool.query('SELECT pg_sleep(0.08)')
    assert.equal((await engine.maintenance('status')).busy, 1)
    assert.equal(await engine.claim(project, { workerId: 'recovery' }), null)
    assert.deepEqual(await engine.maintenance('status'), { enabled: true, busy: 1, jobs: 0, uncertain: 1, deliveries: 0 })
    const ticket = await engine.read(project.id, 'T1')
    await engine.reconcileDispatch(project.id, { requestId: 'resolve', ticketId: 'T1', revision: ticket.revision,
      outcome: 'not_started', detail: 'Operator verified no Cloud dispatch' })
    assert.equal((await engine.maintenance('status')).busy, 0)
  } finally {
    await engine.maintenance('off')
    await pool.query('DELETE FROM rakazo_projects WHERE id = $1', [project.id])
    await pool.end()
  }
})

test('a concurrent worker claim is counted by maintenance or held until dispatch resumes', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const project = { id: randomUUID(), maxConcurrent: 1 }
  try {
    await migrate(pool)
    await engine.lead(project.id, 'approve_plan', { requestId: 'plan', revision: 0, tickets: [item] })
    const [claim, drain] = await Promise.all([
      engine.claim(project, { workerId: 'competing' }), engine.maintenance('on'),
    ])
    assert.equal(drain.busy, claim ? 1 : 0)
    assert.equal(await engine.claim(project, { workerId: 'after-on' }), null)
    if (claim) {
      await engine.recordPrepared(claim)
      assert.equal(await engine.beginDispatch(claim), false)
    }
    assert.equal((await engine.maintenance('status')).busy, 0)
    await engine.maintenance('off')
    assert.ok(await engine.claim(project, { workerId: 'after-off' }))
  } finally {
    await engine.maintenance('off')
    await pool.query('DELETE FROM rakazo_projects WHERE id = $1', [project.id])
    await pool.end()
  }
})

test('engine lifecycle is durable across competing workers, grants, review and recovery', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const first = { id: randomUUID(), maxConcurrent: 1 }
  const other = { id: randomUUID(), maxConcurrent: 1 }
  try {
    await Promise.all([migrate(pool), migrate(pool)])
    const proposal = { requestId: 'plan-1', revision: 0, tickets: [item, { ...item, id: 'T2', dependsOn: ['T1'] }] }
    const accepted = { revision: 1, ticketIds: ['T1', 'T2'], eligible: ['T1'], waiting: ['T2'] }
    assert.deepEqual(await engine.lead(first.id, 'approve_plan', proposal), accepted)
    assert.deepEqual(await engine.lead(first.id, 'approve_plan', proposal), accepted)
    await assert.rejects(engine.lead(first.id, 'approve_plan', {
      ...proposal, requestId: 'plan-2', revision: 1,
      tickets: [{ ...item, dependsOn: ['T2'] }, { ...item, id: 'T2', dependsOn: ['T1'] }],
    }), /cycle/)
    await assert.rejects(engine.lead(first.id, 'approve_plan', { ...proposal, tickets: [item] }), /different arguments/)

    await engine.lead(other.id, 'approve_plan', { ...proposal, tickets: [item] })
    const race = await Promise.all([first, first].map((project, index) =>
      engine.claim(project, { workerId: `worker-${index}`, globalLimit: 1 })))
    assert.equal(race.filter(Boolean).length, 1)
    const claim = race.find(Boolean)
    assert.ok(claim)
    assert.equal(claim.ticket.id, 'T1')
    assert.equal(await engine.claim(other, { workerId: 'different-project', globalLimit: 1 }), null)
    const nonce = await prepare(engine, claim)
    await assert.rejects(engine.beginDispatch(claim), /once/)
    await assert.rejects(engine.claimGrant(other.id, claim.jobId, nonce), EngineError)
    const { token } = await engine.claimGrant(first.id, claim.jobId, nonce, checkout)
    await assert.rejects(engine.claimGrant(first.id, claim.jobId, nonce), EngineError)
    await assert.rejects(engine.callback(first.id, token, 'result', { ...result, baseSha: 'c'.repeat(40) }), /base/)
    await assert.rejects(engine.callback(first.id, token, 'result', { ...result, bytes: 0 }), /nonempty/)
    await engine.lead(first.id, 'send_ticket_input', { requestId: 'input-1', ticketId: 'T1', sequence: 0, text: 'Apply the latest feedback' })
    assert.deepEqual(await engine.callback(first.id, token, 'updates', {}), {
      updates: [{ sequence: 1, text: 'Apply the latest feedback' }], latestSequence: 1,
    })
    await assert.rejects(engine.callback(first.id, token, 'result', result), /all current/)
    await engine.callback(first.id, token, 'ack', { sequence: 1 })
    const callback = { ...result, addressedSequence: 1 }
    const evidence = z.looseObject({ revision: z.number() }).parse(await engine.callback(first.id, token, 'result', callback))
    await assert.rejects(engine.lead(first.id, 'get_review_evidence', { ticketId: 'T1' }), /No review evidence/)
    assert.deepEqual(await engine.callback(first.id, token, 'result', callback), evidence)
    await engine.recordTurnSettled(claim, { outcome: 'completed', detail: 'Cloud run exited' })
    await assert.rejects(engine.verifyGrant(first.id, token), EngineError)
    assert.equal((await engine.read(first.id, claim.ticket.id)).status, 'review')
    const reviewed = z.looseObject({ readyAt: z.iso.datetime() }).parse(
      await engine.lead(first.id, 'get_review_evidence', { ticketId: 'T1' }),
    )
    const { readyAt, ...reviewEvidence } = reviewed
    assert.deepEqual(reviewEvidence, evidence)
    for (const [tool, args] of [['get_work', { ticketId: 'T1' }], ['list_work', {}]]) {
      if (typeof tool !== 'string') throw new Error('Invalid test case')
      assert.doesNotMatch(JSON.stringify(await engine.lead(first.id, tool, args)), /Tests passed/)
    }
    await assert.rejects(engine.lead(first.id, 'record_review', {
      requestId: 'review-1', ticketId: 'T1', revision: evidence.revision, sha256: 'e'.repeat(64), decision: 'approve',
    }), /does not match|no longer matches/)
    await engine.lead(first.id, 'record_review', {
      requestId: 'review-1', ticketId: 'T1', revision: evidence.revision, sha256, decision: 'approve',
    })
    assert.equal(await engine.claim(first, { workerId: 'dependent' }), null)

    const recover = await engine.claim(other, { workerId: 'recovering' })
    assert.ok(recover)
    await engine.claimGrant(other.id, recover.jobId, await prepare(engine, recover), checkout)
    await engine.recordTurnSettled(recover, { outcome: 'unknown', detail: 'Connection dropped' })
    const reading = await engine.read(other.id, 'T1')
    assert.equal(reading.attentionKind, 'dispatch_unknown')
    assert.equal(await engine.claim(other, { workerId: 'no-duplicate' }), null)
    const schedule = { requestId: 'schedule-1', ticketId: 'T1', revision: reading.revision }
    await assert.rejects(engine.lead(other.id, 'change_schedule', { ...schedule, action: 'resume' }), /prior Cloud/)
    await assert.rejects(engine.lead(other.id, 'change_schedule', {
      ...schedule, action: 'reconcile_dispatch', outcome: 'failed', detail: 'Confirmed the Cloud run stopped',
    }))
    await engine.reconcileDispatch(other.id, {
      ...schedule, outcome: 'failed', detail: 'Confirmed the Cloud run stopped',
    })
    await engine.lead(other.id, 'change_schedule', { ...schedule, revision: reading.revision + 1, requestId: 'schedule-2', action: 'resume' })
    const resumed = await engine.claim(other, { workerId: 'resumed' })
    assert.ok(resumed)
    assert.equal(resumed.ticket.baseSha, baseSha)
    assert.equal(resumed.ticket.threadId, reading.threadId)
    assert.notEqual(resumed.jobId, recover.jobId)
    const nextNonce = await prepare(engine, resumed)
    await assert.rejects(engine.claimGrant(other.id, resumed.jobId, nextNonce, { ...checkout, baseSha: 'd'.repeat(40) }), /base/)
    // A v0.2 helper can still claim the run on an already-pinned ticket.
    assert.equal((await engine.claimGrant(other.id, resumed.jobId, nextNonce)).baseSha, baseSha)
  } finally {
    await pool.query('DELETE FROM rakazo_projects WHERE id = ANY($1)', [[first.id, other.id]])
    await pool.end()
  }
})

test('questions and input received after a result coordinate a single continuation', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const project = { id: randomUUID(), maxConcurrent: 1 }
  try {
    await migrate(pool)
    await engine.lead(project.id, 'approve_plan', { requestId: 'plan', revision: 0, tickets: [item] })
    const claim = await engine.claim(project, { workerId: 'first' })
    assert.ok(claim)
    const { token } = await engine.claimGrant(project.id, claim.jobId, await prepare(engine, claim), checkout)
    const callback = (op: 'decision' | 'ack' | 'result', args: unknown) => engine.callback(project.id, token, op, args)
    const threadId = (await engine.read(project.id, 'T1')).threadId
    assert.ok(threadId)
    await callback('result', result)
    await engine.lead(project.id, 'send_ticket_input', { requestId: 'late', ticketId: 'T1', text: 'Arrived after upload', sequence: 0 })
    await callback('ack', { sequence: 1 })
    await engine.recordTurnSettled(claim, { outcome: 'completed', detail: 'Exit was successful' })
    const next = await engine.claim(project, { workerId: 'second' })
    assert.ok(next)
    assert.equal(next.ticket.threadId, threadId)
    assert.equal(next.ticket.baseSha, baseSha)
    assert.equal(next.ticket.acknowledgedSequence, 1)

    const nextGrant = await engine.claimGrant(project.id, next.jobId, await prepare(engine, next), checkout)
    await assert.rejects(engine.callback(project.id, token, 'ack', { sequence: 1 }), EngineError)
    assert.deepEqual(await engine.callback(project.id, nextGrant.token, 'updates', {}), {
      latestSequence: 1, updates: [{ sequence: 1, text: 'Arrived after upload' }],
    })
    await engine.callback(project.id, nextGrant.token, 'decision', { questionId: 'q1', question: 'First question?' })
    await engine.callback(project.id, nextGrant.token, 'decision', { questionId: 'q1', question: 'First question?' })
    await assert.rejects(engine.callback(project.id, nextGrant.token, 'decision', { questionId: 'q1', question: 'Other question?' }), /already in use/)
    await engine.callback(project.id, nextGrant.token, 'decision', { questionId: 'q2', question: 'Second question?' })
    await assert.rejects(engine.callback(project.id, nextGrant.token, 'result', result), /unanswered/)
    await engine.recordTurnSettled(next, { outcome: 'attention', detail: 'Questions pending' })
    await assert.rejects(engine.lead(project.id, 'send_ticket_input', {
      requestId: 'missing', ticketId: 'T1', text: 'Unknown question', questionId: 'unknown', sequence: 1,
    }), /Question does not exist/)
    await engine.lead(project.id, 'send_ticket_input', {
      requestId: 'answer-1', ticketId: 'T1', text: 'First answer', questionId: 'q1', sequence: 1,
    })
    assert.equal(await engine.claim(project, { workerId: 'premature' }), null)
    await assert.rejects(engine.lead(project.id, 'send_ticket_input', {
      requestId: 'duplicate', ticketId: 'T1', text: 'Second answer to same question', questionId: 'q1', sequence: 2,
    }), /already has an answer/)
    await engine.lead(project.id, 'send_ticket_input', {
      requestId: 'answer-2', ticketId: 'T1', text: 'Second answer', questionId: 'q2', sequence: 2,
    })
    const resumed = await engine.claim(project, { workerId: 'resumed' })
    assert.ok(resumed)
    assert.equal(resumed.ticket.threadId, threadId)
    assert.notEqual(resumed.jobId, next.jobId)
    assert.equal(resumed.ticket.decisions.length, 2)
  } finally {
    await pool.query('DELETE FROM rakazo_projects WHERE id = $1', [project.id])
    await pool.end()
  }
})

test('repository bindings and Cloud thread assignments cannot move between projects', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const first = { id: randomUUID(), maxConcurrent: 1 }
  const other = { id: randomUUID(), maxConcurrent: 1 }
  const binding = { repository: 'team/repo', cloudEnvironment: 'env-a', baseBranch: 'main' }
  try {
    await migrate(pool)
    await engine.registerProject(first.id)
    await Promise.all([engine.registerProject(first.id, binding), engine.registerProject(first.id, binding)])
    for (const changed of [
      { ...binding, repository: 'team/other' },
      { ...binding, cloudEnvironment: 'env-b' },
      { ...binding, baseBranch: 'release' },
    ]) {
      await assert.rejects(engine.registerProject(first.id, changed), /persisted binding/)
    }
    await engine.registerProject(other.id, { ...binding, repository: 'team/other' })
    for (const project of [first, other]) {
      await engine.lead(project.id, 'approve_plan', { requestId: 'plan', revision: 0, tickets: [item] })
    }
    const a = await engine.claim(first, { workerId: 'first' })
    const b = await engine.claim(other, { workerId: 'other' })
    assert.ok(a)
    assert.ok(b)
    for (const claim of [a, b]) {
      await engine.recordPrepared(claim)
      await engine.beginDispatch(claim)
    }
    const shared = randomUUID()
    await assert.rejects(engine.recordThread(a, { threadId: 'non-uuid' }))
    const competing = await Promise.allSettled([
      engine.recordThread(a, { threadId: shared }),
      engine.recordThread(b, { threadId: shared.toUpperCase() }),
    ])
    assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1)
    const winner = competing[0]?.status === 'fulfilled' ? a : b
    const loser = winner === a ? b : a
    assert.equal((await engine.read(winner.projectId, 'T1')).threadId, shared)
    assert.equal((await engine.read(loser.projectId, 'T1')).threadId, undefined)
    await engine.recordTurnSettled(loser, { outcome: 'unknown', detail: 'Responding thread mismatched' })
    await assert.rejects(engine.reconcileDispatch(loser.projectId, {
      requestId: 'recover', ticketId: 'T1', revision: 0,
      threadId: shared, outcome: 'failed', detail: 'Cloud evidence checked',
    }), /already bound/)
    const recovery = await engine.read(loser.projectId, 'T1')
    assert.equal(recovery.attentionKind, 'dispatch_unknown')
    await engine.recordTurnSettled(winner, { outcome: 'auth_required', detail: 'Cloud authentication expired' })
    assert.equal((await engine.read(winner.projectId, 'T1')).status, 'auth_required')
    assert.equal(await engine.claim({ id: winner.projectId, maxConcurrent: 1 }, { workerId: 'gated' }), null)
    await engine.lead(winner.projectId, 'change_schedule', { requestId: 'resume', ticketId: 'T1', revision: 0, action: 'resume' })
    await engine.lead(winner.projectId, 'change_schedule', { requestId: 'priority', ticketId: 'T1', revision: 1, action: 'prioritize', priority: 2 })
    assert.equal((await engine.read(winner.projectId, 'T1')).priority, 2)
  } finally {
    await pool.query('DELETE FROM rakazo_projects WHERE id = ANY($1)', [[first.id, other.id]])
    await pool.end()
  }
})

test('expiry before dispatch permits retry while expiry after intent preserves uncertain Cloud work', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const project = { id: randomUUID(), maxConcurrent: 1 }
  try {
    await migrate(pool)
    await engine.lead(project.id, 'approve_plan', { requestId: 'plan', revision: 0, tickets: [item] })
    const prepared = await engine.claim(project, { workerId: 'prepared' })
    assert.ok(prepared)
    await engine.recordPrepared(prepared)
    const { nonce } = await engine.issueGrant(prepared)
    await engine.renewClaim(prepared, 30)
    await pool.query('SELECT pg_sleep(0.08)')

    const beforeDispatch = await Promise.all(['retry-a', 'retry-b'].map(workerId => engine.claim(project, { workerId })))
    const recovered = beforeDispatch.find(Boolean)
    assert.equal(beforeDispatch.filter(Boolean).length, 1)
    assert.ok(recovered)
    assert.equal(recovered.ticket.baseSha, undefined)
    assert.notEqual(recovered.jobId, prepared.jobId)
    await assert.rejects(engine.beginDispatch(prepared), /lease/)
    await assert.rejects(engine.claimGrant(project.id, prepared.jobId, nonce), /invalid or expired/)

    await engine.recordPrepared(recovered)
    const grant = await engine.issueGrant(recovered)
    await engine.beginDispatch(recovered)
    await engine.registerProject(project.id, { repository: checkout.repository, cloudEnvironment: project.id })
    await engine.claimGrant(project.id, recovered.jobId, grant.nonce, checkout)
    await engine.renewClaim(recovered, 30)
    await pool.query('SELECT pg_sleep(0.08)')
    const afterDispatch = await Promise.all(['blocked-a', 'blocked-b'].map(workerId => engine.claim(project, { workerId })))
    assert.deepEqual(afterDispatch, [null, null])
    const uncertain = await engine.read(project.id, 'T1')
    assert.equal(uncertain.uncertainRunId, recovered.jobId)
    assert.equal(uncertain.attentionKind, 'dispatch_unknown')
    assert.match(uncertain.detail ?? '', /expired after dispatch intent/)
    assert.equal(uncertain.threadId, undefined)

    const plan = { requestId: 'different-plan', revision: 1 }
    await assert.rejects(engine.lead(project.id, 'approve_plan', { ...plan, tickets: [{ ...item, id: 'OTHER' }] }), /before removing/)
    await assert.rejects(engine.lead(project.id, 'approve_plan', { ...plan, tickets: [{ ...item, title: 'Replacement' }] }), /before redefining/)
    const schedule = { requestId: 'schedule', ticketId: 'T1', revision: uncertain.revision }
    await assert.rejects(engine.lead(project.id, 'change_schedule', { ...schedule, action: 'cancel' }), /before cancelling/)
    await assert.rejects(engine.lead(project.id, 'change_schedule', { ...schedule, action: 'resume' }), /prior Cloud/)
    await assert.rejects(engine.reconcileDispatch(project.id, { ...schedule, outcome: 'failed', detail: 'Provider shows an accepted turn' }), /observed Cloud thread UUID/)
    await assert.rejects(engine.reconcileDispatch(project.id, { ...schedule, outcome: 'not_started', detail: '   ' }))
    await assert.rejects(engine.reconcileDispatch(project.id, {
      ...schedule, outcome: 'not_started', detail: 'Connection failed',
    }), /recorded acceptance evidence/)
    assert.equal(await engine.claim(project, { workerId: 'still-blocked' }), null)

    const threadId = randomUUID()
    await engine.reconcileDispatch(project.id, { ...schedule, outcome: 'failed', threadId, detail: 'Found stopped turn in Cloud.' })
    await engine.lead(project.id, 'change_schedule', { ...schedule, requestId: 'resume', revision: uncertain.revision + 1, action: 'resume' })
    const next = await engine.claim(project, { workerId: 'continues-observed-thread' })
    assert.ok(next)
    assert.equal(next.ticket.threadId, threadId)
    assert.notEqual(next.jobId, recovered.jobId)
  } finally {
    await pool.query('DELETE FROM rakazo_projects WHERE id = $1', [project.id])
    await pool.end()
  }
})

test('updates page by sequence with a byte ceiling and preserve the full backlog', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const engine = new Engine(pool)
  const project = { id: randomUUID(), maxConcurrent: 1 }
  try {
    await migrate(pool)
    await engine.lead(project.id, 'approve_plan', { requestId: 'plan', revision: 0, tickets: [item] })
    const claim = await engine.claim(project, { workerId: 'paging' })
    assert.ok(claim)
    const { token } = await engine.claimGrant(project.id, claim.jobId, await prepare(engine, claim), checkout)
    for (let sequence = 0; sequence < 13; sequence++) {
      await engine.lead(project.id, 'send_ticket_input', {
        requestId: `input-${sequence}`, ticketId: 'T1', sequence, text: 'a'.repeat(48_000),
      })
    }
    const page = z.object({
      updates: z.array(z.object({sequence: z.number()})), latestSequence: z.number(), nextSequence: z.number().optional(),
    })
    const raw = await engine.callback(project.id, token, 'updates', {})
    const first = page.parse(raw)
    assert.equal(first.latestSequence, 13)
    assert.equal(first.nextSequence, first.updates.at(-1)?.sequence)
    assert.ok(first.nextSequence)
    assert.ok(Buffer.byteLength(JSON.stringify(raw)) < 513 * 1024)
    await engine.callback(project.id, token, 'ack', { sequence: 13 })
    const final = page.parse(await engine.callback(project.id, token, 'updates', { afterSequence: first.nextSequence }))
    assert.equal(final.nextSequence, undefined)
    assert.deepEqual([...first.updates, ...final.updates].map(update => update.sequence), Array.from({length: 13}, (_, index) => index + 1))
    assert.deepEqual(await engine.callback(project.id, token, 'updates', {}), { updates: [], latestSequence: 13 })
  } finally {
    await pool.query('DELETE FROM rakazo_projects WHERE id = $1', [project.id])
    await pool.end()
  }
})
