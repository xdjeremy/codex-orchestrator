import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import { Pool } from 'pg'
import { migrate } from '../src/db.js'
import { Engine } from '../src/engine.js'
import { ProjectRegistry, registrationSchema } from '../src/registry.js'

const url = process.env.PG_TEST_URL
function specification() {
  return { id: randomUUID(), repository: 'Example/Test', cloudEnvironment: randomUUID(),
    rakazoWebhookUrl: 'https://rakazo.example/api/v1/bots/trial/webhook' }
}
function credentials() {
  const hash = () => randomBytes(32).toString('hex')
  return { leadHash: hash(), workerHash: hash(), packetHash: hash(), webhookCiphertext: 'test-sealed-envelope' }
}

test('registration requires an executable saved Cloud environment ID', () => {
  const spec = specification()
  assert.equal(registrationSchema.safeParse({ ...spec, cloudEnvironment: ' --invalid-option' }).success, false)
  assert.equal(registrationSchema.parse({ ...spec, cloudEnvironment: 'env-123' }).cloudEnvironment, 'env-123')
})

test('registry preserves pending and active project identity across retries and concurrent claims', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const registry = new ProjectRegistry(pool)
  const engine = new Engine(pool)
  const project = specification()
  const second = specification()
  const pair = credentials()
  try {
    await migrate(pool)
    const [prepared, repeat] = await Promise.all([registry.prepare(project), registry.prepare(project)])
    assert.deepEqual(prepared, repeat)
    assert.equal(prepared.repository, 'example/test')
    assert.equal(prepared.state, 'awaiting_credentials')
    await assert.rejects(registry.prepare({ ...project, cloudEnvironment: 'replacement' }), /another binding/)
    await assert.rejects(registry.prepare({ ...second, cloudEnvironment: project.cloudEnvironment }), /another project/)
    await assert.rejects(registry.complete(project.id, randomUUID(), pair), /challenge/)
    const { challenge } = prepared
    assert.equal((await registry.complete(project.id, challenge, pair)).state, 'checking_repository')
    assert.equal((await registry.complete(project.id, challenge, { ...pair, webhookCiphertext: 'new-random-iv' })).state,
      'checking_repository')
    await assert.rejects(registry.complete(project.id, challenge, { ...pair, packetHash: credentials().packetHash }), /already been paired/)
    const secondSetup = await registry.prepare(second)
    // Token uniqueness applies across roles as well as across projects. A failed insertion rolls back both new keys.
    await assert.rejects(registry.complete(second.id, secondSetup.challenge, { ...credentials(), workerHash: pair.leadHash }), /already in use/)
    assert.equal((await registry.status(second.id))?.state, 'awaiting_credentials')
    assert.equal(await registry.authorizeLead(project.id, pair.leadHash), false)
    assert.equal(await registry.callbackProject(pair.workerHash), null)
    const checks = (await Promise.all([registry.claimCheck(), registry.claimCheck()])).filter(check => check !== null)
    assert.equal(checks.length, 1)
    assert.equal(checks[0].registration.id, project.id)
    assert.equal(checks[0].webhookCiphertext, pair.webhookCiphertext)
    await registry.retryCheck(checks[0], 'Install the pinned kit')
    assert.equal((await registry.status(project.id))?.state, 'needs_attention')
    await registry.activate(checks[0], 'wrong-branch')
    assert.equal(await registry.claimCheck(), null)
    await pool.query('UPDATE rakazo_projects SET next_registration_check=now() WHERE id=$1', [project.id])
    const check = await registry.claimCheck()
    assert.ok(check && check.token !== checks[0].token)
    await registry.activate(check, 'release/current')
    const persisted = await new ProjectRegistry(pool).status(project.id)
    assert.equal(persisted?.state, 'active')
    assert.equal(persisted.baseBranch, 'release/current')
    assert.equal(persisted.detail, null)
    await assert.rejects(registry.discardPending(project.id, challenge), /matching pending/)
    const retryCredentials = credentials()
    await registry.complete(second.id, secondSetup.challenge, retryCredentials)
    const stale = await registry.claimCheck()
    assert.ok(stale && stale.registration.id === second.id)
    assert.deepEqual(await registry.discardPending(second.id, secondSetup.challenge), { discarded: true })
    assert.deepEqual(await registry.discardPending(second.id, secondSetup.challenge), { discarded: false })
    const readded = await registry.prepare({ ...second, cloudEnvironment: randomUUID() })
    assert.notEqual(readded.challenge, secondSetup.challenge)
    await assert.rejects(registry.discardPending(second.id, secondSetup.challenge), /matching pending/)
    await registry.activate(stale, 'stale')
    await registry.retryCheck(stale, 'stale')
    assert.equal((await registry.status(second.id))?.state, 'awaiting_credentials')
    assert.equal(await registry.authorizeLead(project.id, pair.leadHash), true)
    assert.equal(await registry.authorizeLead(second.id, pair.leadHash), false)
    assert.equal(await registry.authorizeLead(project.id, pair.workerHash), false)
    assert.equal(await registry.callbackProject(pair.leadHash), null)
    assert.deepEqual(await registry.callbackProject(pair.workerHash), { id: project.id, repository: 'example/test' })
    assert.equal((await registry.active()).find(r => r.id === project.id)?.baseBranch, 'release/current')
    await assert.rejects(engine.registerProject(second.id, { repository: second.repository, baseBranch: 'main', cloudEnvironment: project.cloudEnvironment }), /reserved/)
  } finally {
    await pool.query('DELETE FROM rakazo_projects WHERE id = ANY($1)', [[project.id, second.id]])
    await pool.end()
  }
})

test('new project cannot adopt existing state or a legacy project’s Cloud environment', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  const registry = new ProjectRegistry(pool)
  const engine = new Engine(pool)
  const legacy = specification()
  const proposed = specification()
  try {
    await migrate(pool)
    await engine.registerProject(legacy.id, { repository: 'acme/test', baseBranch: 'main', cloudEnvironment: legacy.cloudEnvironment })
    await assert.rejects(registry.prepare(legacy), /another binding/)
    await assert.rejects(registry.prepare({ ...proposed, cloudEnvironment: legacy.cloudEnvironment }), /another project/)
  } finally {
    await pool.query('DELETE FROM rakazo_projects WHERE id=ANY($1)', [[legacy.id, proposed.id]])
    await pool.end()
  }
})
