// Run inside the disposable release's API container with node --input-type=module -.
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { Artifacts } from './dist/artifacts.js'
import { Engine } from './dist/engine.js'
import { apiProjects } from './dist/config.js'

const project = 'trial'
if (process.argv[2] === 'seed') {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  try {
    const engine = new Engine(pool)
    const baseSha = 'a'.repeat(40)
    await engine.lead(project, 'approve_plan', {
      revision: 0, requestId: 'plan', tickets: ['WAIT', 'PATCH'].map(id => ({
        id, title: id, description: id, acceptance: ['One small change'],
      })),
    })
    for (const id of ['WAIT', 'PATCH']) {
      const claim = await engine.claim({ id: project, maxConcurrent: 1 }, { workerId: 'fixture' })
      assert.equal(claim?.ticket.id, id)
      await engine.recordPrepared(claim)
      const { nonce } = await engine.issueGrant(claim)
      assert.ok(await engine.beginDispatch(claim))
      await engine.recordThread(claim, { threadId: randomUUID() })
      const { workerKey, repository } = apiProjects().find(p => p.id === project)
      const response = await fetch('http://127.0.0.1:8787/orchestrator/worker/v1/claim', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-orchestrator-project-key': workerKey },
        body: JSON.stringify({ project, runId: claim.jobId, nonce, repository, baseSha }),
      })
      assert.equal(response.status, 200)
      const { token } = await response.json()
      if (id === 'WAIT') {
        await engine.callback(project, token, 'decision', { questionId: 'q', question: 'Which wording?' })
      } else {
        const bytes = Buffer.from('sample patch in the release fixture\n')
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        await engine.callback(project, token, 'result', {
          baseSha, sha256, checks: 'Test passed', summary: 'Review fixture', addressedSequence: 0, bytes: bytes.length,
        }, () => new Artifacts(process.env.ARTIFACT_DIR).put(project, sha256, bytes))
      }
      await engine.recordTurnSettled(claim, { outcome: 'completed', detail: 'Fixture turn settled' })
    }
    // No external webhook delivery in the fixture.
    for (;;) {
      const item = await engine.leaseOutbox(project)
      if (!item) break
      await engine.completeOutbox(project, { id: item.id, leaseToken: item.leaseToken })
    }
  } finally { await pool.end() }
} else {
  const token = (await readFile(process.env.API_SECRETS_DIR + '/' + project + '/lead-token', 'utf8')).trim()
  async function rpc(method, params) {
    const r = await fetch('http://orchestrator-api:8080/mcp/' + project, { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    assert.equal(r.status, 200)
    const body = await r.text()
    const message = r.headers.get('content-type')?.startsWith('text/event-stream')
      ? body.split('\n').find(line => line.startsWith('data: '))?.slice(6) : body
    const { result } = JSON.parse(message)
    assert.ok(result && !result.isError)
    return result
  }
  async function call(name, args) {
    const result = await rpc('tools/call', { name, arguments: args })
    return JSON.parse(result.content[0].text)
  }
  const hello = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {
    name: 'disposable-release-check', version: '1.0.0',
  } })
  assert.ok(hello.protocolVersion)
  const ticket = await call('get_work', { ticketId: 'WAIT' })
  assert.equal(ticket.attentionKind, 'awaiting_input')
  assert.ok(ticket.threadId)
  assert.equal(ticket.decisions[0].questionId, 'q')
  const patch = await call('get_review_evidence', { ticketId: 'PATCH' })
  assert.equal(createHash('sha256').update(Buffer.from(patch.patchBase64, 'base64')).digest('hex'), patch.sha256)
  console.log(JSON.stringify({ thread: ticket.threadId, sha: patch.sha256, patch: patch.patchBase64 }))
}
