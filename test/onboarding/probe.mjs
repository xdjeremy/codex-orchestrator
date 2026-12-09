// A Rakazo-compatible MCP client inside the isolated API container.
import assert from 'node:assert/strict'
import { createHash, createPublicKey, webcrypto } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { setTimeout as delay } from 'node:timers/promises'

const base = 'http://orchestrator-api:8080'
const owner = (await readFile('/run/orchestrator/api/_onboarding/owner-token', 'utf8')).trim()
const spki = createPublicKey(await readFile('/run/orchestrator/api/_onboarding/enrollment-private.pem'))
  .export({ type: 'spki', format: 'der' })
const fingerprint = createHash('sha256').update(spki).digest('hex')

async function rpc(path, token, method, params) {
  const response = await fetch(base + path, { method: 'POST', headers: { authorization: 'Bearer ' + token,
    accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, id: 1, params }) })
  assert.equal(response.status, 200, method + ' on ' + path)
  const body = await response.text()
  const line = response.headers.get('content-type')?.startsWith('text/event-stream')
    ? body.split('\n').find(s => s.startsWith('data: ')).slice(6) : body
  const message = JSON.parse(line)
  assert.ok(message.result && !message.result.isError, method + ' on ' + path + ': ' + (message.result?.content?.[0]?.text ?? 'unavailable'))
  return message.result
}
async function call(path, token, name, args) {
  const r = await rpc(path, token, 'tools/call', { name, arguments: args })
  return JSON.parse(r.content[0].text)
}
const setup = (name, args) => call('/owner/mcp', owner, name, args)
const { tools } = await rpc('/owner/mcp', owner, 'tools/list', {})
const uri = tools.find(tool => tool.name === 'prepare_project')._meta.ui.resourceUri
const { contents: [form] } = await rpc('/owner/mcp', owner, 'resources/read', { uri })
assert.equal(form.mimeType, 'text/html;profile=mcp-app')
assert.equal(form.text, await readFile('/fixture/pair-project.html', 'utf8'))
const script = /<script(?: [^>]*)?>([\s\S]*?)<\/script>/i.exec(form.text)[1]
const seal = runInNewContext(script + '\n;sealCredentials', { crypto: webcrypto, TextEncoder, atob, btoa, Uint8Array })
async function until(read, ready) {
  const end = Date.now() + 60000
  for (;;) {
    const value = await read()
    if (ready(value)) return value
    assert.ok(Date.now() < end, 'timed out: ' + JSON.stringify(value))
    await delay(250)
  }
}
async function connect(id) {
  const request = { id, repository: 'fixture/' + id, cloudEnvironment: 'env-' + id, maxConcurrent: 1,
    rakazoWebhookUrl: 'https://fixture.invalid/api/v1/bots/' + id + '/webhook' }
  const { pairing } = await setup('prepare_project', request)
  const { packet, leadToken, workerKey } = await seal(pairing, fingerprint, 'fixture-signing-secret-long-enough-' + id)
  await writeFile('/handoff/' + id + '.cloud-key', workerKey)
  await setup('complete_project_pairing', { id, packet })
  const state = await until(() => setup('get_project_setup', { id }), status => (status.project ?? status).state === 'active')
  assert.equal((state.project ?? state).cloudEnvironment, request.cloudEnvironment)
  const lead = (name, args) => call('/mcp/' + id, leadToken, name, args)
  assert.deepEqual(await lead('list_work', {}), { revision: 0, tickets: [] })
  await lead('approve_plan', { revision: 0, requestId: 'test-plan', tickets: [{
    id: 'TICKET-1', title: 'Small patch', description: 'Produce one patch', acceptance: ['Check passed'],
  }] })
  return { leadToken, ticket: () => lead('get_work', { ticketId: 'TICKET-1' }),
    evidence: () => lead('get_review_evidence', { ticketId: 'TICKET-1' }) }
}

const first = await connect('alpha')
const working = await until(first.ticket, t => t.status === 'running' && t.threadId)
const second = await connect('bravo')
const reviewed = await until(second.ticket, t => t.status === 'review')
assert.notEqual(working.threadId, reviewed.threadId)
assert.equal((await first.ticket()).threadId, working.threadId)
assert.equal((await first.ticket()).status, 'running')
assert.equal(await fetch(base + '/mcp/bravo', { headers: { authorization: 'Bearer ' + first.leadToken } }).then(r => r.status), 401)
await writeFile('/handoff/alpha.finish', '')
assert.equal((await until(first.ticket, t => t.status === 'review')).threadId, working.threadId)
for (const [lead, id] of [[first, 'alpha'], [second, 'bravo']]) {
  const evidence = await lead.evidence()
  assert.equal(evidence.baseSha, await readFile('/handoff/' + id + '.base', 'utf8'))
  const patch = Buffer.from(evidence.patchBase64, 'base64')
  assert.equal(createHash('sha256').update(patch).digest('hex'), evidence.sha256)
  assert.ok(patch.toString().includes('+Trial for fixture/' + id))
}
console.log('Both MCP projects produced separate reviewed artifacts while the first Cloud turn stayed active.')
