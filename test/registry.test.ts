import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { Pool } from 'pg'
import { migrate, transaction } from '../src/db.js'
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

test('registry preserves pending and active project identity across retries and concurrent pairings', { skip: !url }, async () => {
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
    assert.equal(await registry.authorizeLead(project.id, pair.leadHash), false)
    assert.equal(await registry.callbackProject(pair.workerHash), null)
    const paired = await Promise.all([
      registry.complete(project.id, challenge, pair),
      registry.complete(project.id, challenge, { ...pair, webhookCiphertext: 'new-random-iv' }),
    ])
    assert.deepEqual(paired[0], paired[1])
    assert.equal(paired[0].state, 'active')
    await assert.rejects(registry.complete(project.id, challenge, { ...pair, packetHash: credentials().packetHash }), /already been paired/)
    const secondSetup = await registry.prepare(second)
    // Token uniqueness applies across roles as well as across projects. A failed insertion rolls back both new keys.
    await assert.rejects(registry.complete(second.id, secondSetup.challenge, { ...credentials(), workerHash: pair.leadHash }), /already in use/)
    assert.equal((await registry.status(second.id))?.state, 'awaiting_credentials')
    assert.deepEqual(await new ProjectRegistry(pool).status(project.id), paired[0])
    await assert.rejects(registry.discardPending(project.id, challenge), /matching pending/)
    assert.deepEqual(await registry.discardPending(second.id, secondSetup.challenge), { discarded: true })
    assert.deepEqual(await registry.discardPending(second.id, secondSetup.challenge), { discarded: false })
    const readded = await registry.prepare({ ...second, cloudEnvironment: randomUUID() })
    assert.notEqual(readded.challenge, secondSetup.challenge)
    await assert.rejects(registry.discardPending(second.id, secondSetup.challenge), /matching pending/)
    await assert.rejects(registry.complete(second.id, secondSetup.challenge, credentials()), /challenge/)
    assert.equal((await registry.status(second.id))?.state, 'awaiting_credentials')
    assert.equal(await registry.authorizeLead(project.id, pair.leadHash), true)
    assert.equal(await registry.authorizeLead(second.id, pair.leadHash), false)
    assert.equal(await registry.authorizeLead(project.id, pair.workerHash), false)
    assert.equal(await registry.callbackProject(pair.leadHash), null)
    assert.deepEqual(await registry.callbackProject(pair.workerHash), { id: project.id, repository: 'example/test' })
    assert.equal((await registry.active()).find(r => r.id === project.id)?.cloudEnvironment, project.cloudEnvironment)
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

test('upgrade activates a paired v0.2 environment waiting for GitHub and preserves unpaired and active projects', { skip: !url }, async () => {
  const pool = new Pool({ connectionString: url })
  try {
    await migrate(pool)
    await transaction(pool, async client => {
      await client.query('CREATE TEMP TABLE rakazo_projects (LIKE rakazo_projects INCLUDING DEFAULTS) ON COMMIT DROP')
      const registration = registrationSchema.parse(specification())
      const binding = { cloudEnvironment: registration.cloudEnvironment, repository: registration.repository }
      const previous = { ...binding, baseBranch: 'old-branch' }
      await client.query(`INSERT INTO rakazo_projects
          (id, registration, enrollment_packet, webhook_ciphertext, binding, registration_error)
        VALUES ('paired',$1,'digest','sealed',NULL,'Could not read repo'),
        ('active',$1,'digest','sealed',$2,NULL),('awaiting',$1,NULL,NULL,NULL,NULL)`, [registration, previous])
      const migration = await readFile(new URL('../migrations/006_pair_existing_environments.sql', import.meta.url), 'utf8')
      await client.query(migration)
      const { rows } = await client.query(`SELECT id,binding,enrollment_packet,webhook_ciphertext,registration_error
        FROM rakazo_projects ORDER BY id`)
      assert.deepEqual(rows.map(r => r.binding), [previous, null, binding])
      assert.equal(rows[2].enrollment_packet, 'digest')
      assert.equal(rows[2].webhook_ciphertext, 'sealed')
      assert.equal(rows[2].registration_error, null)
    })
  } finally { await pool.end() }
})
