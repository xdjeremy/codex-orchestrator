import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Pool } from 'pg'
import { makeListeners } from '../src/api.js'
import { Artifacts } from '../src/artifacts.js'
import { migrate } from '../src/db.js'
import { Engine } from '../src/engine.js'
import { executeClaim, deliverNotification } from '../src/worker.js'

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + address.port
}
test('legacy MCP lead, worker-only listener and PostgreSQL withstand a late correction and restart', { skip: !process.env.PG_TEST_URL }, async t => {
  const pool = new Pool({ connectionString: process.env.PG_TEST_URL })
  const tmp = await mkdtemp(join(tmpdir(), 'rakazo-artifacts-'))
  const engine = new Engine(pool)
  const project = { id: 'smoke-' + randomUUID(), repository: 'test/demo', baseBranch: 'main', maxConcurrent: 1,
    cloudEnvironment: 'env_fixture', rakazoWebhookUrl: 'https://example.org/api/v1/bots/lead/webhook',
    leadToken: randomUUID(), workerKey: randomUUID() }
  const other = { ...project, id: 'other-' + randomUUID(), leadToken: randomUUID(), workerKey: randomUUID() }
  const { api, callbacks } = makeListeners(pool, engine, [project, other], new Artifacts(tmp))
  const client = new Client({ name: 'rakazo-compatible-smoke', version: '1.0.0' })
  t.after(async () => {
    await client.close()
    for (const server of [api, callbacks]) if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await pool.query('DELETE FROM rakazo_projects WHERE id = ANY($1::text[])', [[project.id, other.id]])
    await pool.end()
    await rm(tmp, { recursive: true })
  })
  await migrate(pool)
  for (const p of [project, other]) {
    await engine.registerProject(p.id, { repository: p.repository, cloudEnvironment: p.cloudEnvironment })
  }
  const lead = await listen(api)
  const callback = await listen(callbacks)
  const base = 'a'.repeat(40)
  const thread = randomUUID()
  const headers = { authorization: 'Bearer ' + project.leadToken }
  await client.connect(new StreamableHTTPClientTransport(new URL(lead + '/mcp/' + project.id), { requestInit: { headers } }))
  const tools = await client.listTools()
  assert.equal(tools.tools.length, 7)
  assert.equal((await fetch(callback + '/mcp/' + project.id, { headers })).status, 404)
  assert.equal((await fetch(lead + '/mcp/' + other.id, { headers })).status, 401)
  assert.equal((await fetch(lead + '/orchestrator/worker/v1/result')).status, 404)
  async function call(name: string, args: Record<string, unknown> = {}) {
    const r = await client.callTool({ name, arguments: args })
    const message = (r.content as { text: string }[])[0].text
    assert(!r.isError, name + ': ' + message)
    return JSON.parse(message)
  }
  async function post(op: string, body: unknown, token = '', key = project.workerKey) {
    return fetch(callback + '/orchestrator/worker/v1/' + op, { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-orchestrator-project-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  }
  const ticket = { id: 'A', title: 'Update a fixture', description: 'Change one file', acceptance: ['Check fixture'] }
  const plan = { revision: 0, requestId: 'plan', tickets: [ticket, { ...ticket, id: 'B', dependsOn: ['A'] }] }
  assert.deepEqual((await call('approve_plan', plan)).waiting, ['B'])
  assert.deepEqual((await call('approve_plan', plan)).eligible, ['A'])
  const patch = Buffer.from('diff --git a/note b/note\nnew file mode 100644\n--- /dev/null\n+++ b/note\n@@ -0,0 +1 @@\n+sample\n')
  const sha256 = createHash('sha256').update(patch).digest('hex')
  let launches = 0
  for (const step of [0, 1, 2]) {
    const restarted = new Engine(pool)
    const claim = await restarted.claim(project, { workerId: 'process-' + step })
    assert.equal(claim?.ticket.id, 'A')
    assert(claim)
    await executeClaim(restarted, project, claim, async input => {
      launches++
      assert.equal(input.threadId, step ? thread : undefined)
      await input.onThread(thread)
      const nonce = /--nonce (\S+)/.exec(input.prompt)?.[1]
      assert(nonce)
      const exchange = { project: project.id, runId: claim.jobId, nonce }
      assert.notEqual((await post('claim', exchange, '', other.workerKey)).status, 200)
      if (!step) {
        assert.doesNotMatch(input.prompt, /--base-sha /)
        assert.equal((await post('claim', exchange)).status, 409)
        assert.equal((await post('claim', { ...exchange, repository: 'test/foreign', baseSha: base })).status, 409)
      } else {
        assert.ok(input.prompt.includes('--base-sha ' + base))
      }
      const claimed = await post('claim', { ...exchange, repository: project.repository, baseSha: base })
      assert.equal(claimed.status, 200)
      const { token } = await claimed.json() as { token: string }
      assert.equal((await post('updates', {}, token, other.workerKey)).status, 401)
      if (step === 0) {
        assert.equal((await post('decision', { questionId: 'style', question: 'Which wording?' }, token)).status, 200)
      } else {
        assert.equal((await post('updates', {}, token)).status, 200)
        assert.equal((await post('ack', { sequence: step }, token)).status, 200)
        const submission = { baseSha: base, sha256, checks: 'fixture exit 0', summary: 'Review note', addressedSequence: step, patchBase64: patch.toString('base64') }
        assert.equal((await post('result', { ...submission, sha256: '0'.repeat(64) }, token)).status, 400)
        const stray = Buffer.from('rejected late result')
        const strayDigest = createHash('sha256').update(stray).digest('hex')
        assert.equal((await post('result', { ...submission, addressedSequence: step + 1, sha256: strayDigest, patchBase64: stray.toString('base64') }, token)).status, 409)
        await assert.rejects(access(join(tmp, project.id, strayDigest.slice(0, 2), strayDigest)), { code: 'ENOENT' })
        assert.equal((await post('result', submission, token)).status, 200)
        if (step === 1) await call('send_ticket_input', { requestId: 'correction', ticketId: 'A', sequence: 1, text: 'Use revised wording.' })
      }
      return { status: 'completed', detail: 'Fixture turn ended' }
    }, new AbortController().signal)
    if (step === 0) {
      let notices = 0
      await deliverNotification(restarted, project.id, { async send(n) { assert.match(n.title, /decision/); notices++ } })
      assert.equal(notices, 1)
      await call('send_ticket_input', { requestId: 'answer', ticketId: 'A', sequence: 0, questionId: 'style', text: 'Use sample.' })
    }
    if (step === 1) assert.equal((await call('get_work', { ticketId: 'A' })).status, 'queued')
  }
  assert.equal(launches, 3)
  const evidence = await call('get_review_evidence', { ticketId: 'A' })
  assert.equal(evidence.baseSha, base)
  assert.equal(evidence.repository, project.repository)
  assert.equal(evidence.sha256, sha256)
  assert.equal(evidence.patchBase64, patch.toString('base64'))
  assert.equal(evidence.checks, 'fixture exit 0')
  await call('record_review', { requestId: 'review', ticketId: 'A', revision: evidence.revision, sha256, decision: 'approve' })
  assert.equal(await engine.claim(project, { workerId: 'restart' }), null)
})
