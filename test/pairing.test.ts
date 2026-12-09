import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, webcrypto } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Pool } from 'pg'
import { makeListeners } from '../src/api.js'
import { Artifacts } from '../src/artifacts.js'
import { migrate } from '../src/db.js'
import { Engine } from '../src/engine.js'
import { credentialHash, openPairing, openWebhook, sealWebhook } from '../src/pairing.js'
import { ProjectRegistry } from '../src/registry.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const spki = publicKey.export({ type: 'spki', format: 'der' })
const fingerprint = createHash('sha256').update(spki).digest('hex')
const owner = { privateKey, publicKey: spki.toString('base64'), dataKey: randomBytes(32), ownerToken: randomUUID(), origin: 'https://rakazo.example' }
const metadata = { id: 'pair-' + randomUUID(), repository: 'fixture/demo', rakazoWebhookUrl: owner.origin + '/api/v1/bots/demo/webhook',
  cloudEnvironment: 'env-' + randomUUID(), maxConcurrent: 1 }
const secret = 'a-synthetic-secret-issued-by-the-webhook-routine'
const page = await readFile(new URL('../deploy/pair-project.html', import.meta.url), 'utf8')
const browserFunctions = /<script>([\s\S]*?)<\/script>/.exec(page)![1]
const seal = runInNewContext(browserFunctions + '\n;sealCredentials', { crypto: webcrypto, TextEncoder, atob, btoa, Uint8Array }) as
  (pairing: unknown, fingerprint: string, webhook: string) => Promise<{ leadToken: string; workerKey: string; packet: string }>

test('offline browser verifies the trusted key and seals the tenant-bound webhook and two credential hashes', async () => {
  const pairing = { ...metadata, publicKey: owner.publicKey, challenge: randomUUID() }
  await assert.rejects(seal(pairing, '0'.repeat(64), secret), /fingerprint/)
  const { leadToken, workerKey, packet } = await seal(pairing, fingerprint, secret)
  assert.notEqual(leadToken, workerKey)
  const opened = openPairing(privateKey, packet)
  assert.equal(opened.webhookSecret, secret)
  assert.equal(opened.leadHash, credentialHash(leadToken))
  assert.equal(opened.workerHash, credentialHash(workerKey))
  const stored = sealWebhook(owner.dataKey, metadata.id, secret)
  assert.equal(openWebhook(owner.dataKey, metadata.id, stored), secret)
  assert.throws(() => openWebhook(owner.dataKey, 'another-id', stored))
  const parts = packet.split('.')
  const bytes = Buffer.from(parts[3], 'base64url')
  bytes[0] ^= 1
  parts[3] = bytes.toString('base64url')
  assert.throws(() => openPairing(privateKey, parts.join('.')))
})

test('embedded viewer accepts only its parent tool result and sends protocol messages without form values', () => {
  const scripts = Array.from(page.matchAll(/<script>([\s\S]*?)<\/script>/g), match => match[1])
  const messages: Record<string, unknown>[] = []
  const host = { postMessage(message: Record<string, unknown>) { messages.push(message) } }
  const fields = new Map<string, {value: string; hidden?: boolean; readOnly?: boolean; dispatchEvent(): void}>()
  const field = (id: string) => {
    if (!fields.has(id)) fields.set(id, { value: '', dispatchEvent() {} })
    return fields.get(id)!
  }
  let receive!: (event: {source: unknown; data: unknown}) => void
  const window = { parent: host, addEventListener: (kind: string, callback: typeof receive) => {
    assert.equal(kind, 'message')
    receive = callback
  } }
  runInNewContext(scripts[0] + scripts[2], { window, field, Event })
  assert.equal(messages[0].method, 'ui/initialize')
  const reply = { jsonrpc: '2.0', id: messages[0].id, result: {protocolVersion: '2026-01-26'} }
  const pairing = { ...metadata, publicKey: owner.publicKey, challenge: randomUUID() }
  const toolResult = { jsonrpc: '2.0', method: 'ui/notifications/tool-result',
    params: { content: [{ type: 'text', text: JSON.stringify({ pairing }) }] } }
  receive({ source: {}, data: reply })
  receive({ source: host, data: toolResult })
  assert.equal(field('pairing').value, '')
  receive({ source: host, data: reply })
  receive({ source: {}, data: toolResult })
  assert.equal(field('pairing').value, '')
  receive({ source: host, data: toolResult })
  assert.deepEqual(JSON.parse(field('pairing').value), pairing)
  assert.deepEqual(messages.map(m => m.method), ['ui/initialize', 'ui/notifications/initialized', 'ui/notifications/size-changed'])
  for (const id of ['lead', 'worker', 'packet', 'webhook']) field(id).value = secret
  receive({ source: host, data: { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 1 } })
  assert.equal(messages.at(-1)?.id, 1)
  assert(!JSON.stringify(messages).includes(secret))
  for (const id of ['lead', 'worker', 'packet', 'webhook']) assert.equal(field(id).value, '')
})

test('owner pairing immediately enables only that project’s lead and worker credentials',
  { skip: !process.env.PG_TEST_URL }, async t => {
    const pool = new Pool({ connectionString: process.env.PG_TEST_URL })
    const registry = new ProjectRegistry(pool)
    await migrate(pool)
    const { api, callbacks } = makeListeners(pool, new Engine(pool), [], new Artifacts('/unused'), owner)
    const mime = 'text/html;profile=mcp-app'
    const capabilities = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [mime] } } }
    const client = new Client({ name: 'owner-test', version: '1' }, { capabilities })
    t.after(async () => {
      await client.close()
      for (const s of [api, callbacks]) if (s.listening) await new Promise<void>(r => s.close(() => r()))
      await pool.query('DELETE FROM rakazo_projects WHERE id=$1', [metadata.id])
      await pool.end()
    })
    async function origin(server: typeof api) {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const a = server.address()
      assert(a && typeof a !== 'string')
      return 'http://127.0.0.1:' + a.port
    }
    const base = await origin(api)
    const publicBase = await origin(callbacks)
    const headers = { authorization: 'Bearer ' + owner.ownerToken }
    assert.equal((await fetch(publicBase + '/owner/mcp', { headers })).status, 404)
    assert.equal((await fetch(base + '/owner/mcp')).status, 401)
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/owner/mcp'), { requestInit: { headers } }))
    const listed = (await client.listTools()).tools
    assert.deepEqual(listed.map(t => t.name).sort(), ['complete_project_pairing', 'discard_pending_project', 'get_project_setup', 'prepare_project'])
    const appUri = 'ui://rakazo-orchestrator/pair-project.html'
    assert.deepEqual(listed.find(t => t.name === 'prepare_project')?._meta?.ui, { resourceUri: appUri })
    assert.equal(listed.filter(t => t._meta?.ui).length, 1)
    const resources = (await client.listResources()).resources
    assert.deepEqual(resources.map(r => [r.uri, r.mimeType]), [[appUri, mime]])
    const document = (await client.readResource({ uri: appUri })).contents[0]
    assert.equal(document.text, page)
    assert.equal(document.mimeType, mime)
    assert.deepEqual(document._meta?.ui, { csp: { connectDomains: [], resourceDomains: [] } })
    const legacyHello = await fetch(base + '/owner/mcp', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities, clientInfo: { name: 'legacy-owner', version: '1' } } }),
    })
    assert.equal(legacyHello.status, 200)
    const response = await legacyHello.text()
    const event = response.split('\n').find(line => line.startsWith('data: '))
    const hello = JSON.parse(event ? event.slice(6) : response).result
    assert.equal(hello.protocolVersion, '2025-03-26')
    assert.ok(hello.capabilities.resources && hello.capabilities.tools)
    async function call(name: string, args: Record<string, unknown>, fails = false) {
      const r = await client.callTool({ name, arguments: args })
      assert.equal(!!r.isError, fails, JSON.stringify(r))
      return (r.content as {text: string}[])[0].text
    }
    await call('prepare_project', { ...metadata, rakazoWebhookUrl: 'https://other.example/api/v1/bots/lead/webhook' }, true)
    const { pairing } = JSON.parse(await call('prepare_project', metadata))
    const result = await seal(pairing, fingerprint, secret)
    const submitted = { id: metadata.id, packet: result.packet }
    const forged = await seal({ ...pairing, cloudEnvironment: 'other' }, fingerprint, secret)
    await call('complete_project_pairing', { ...submitted, packet: forged.packet }, true)
    const ready = await call('complete_project_pairing', submitted)
    assert.equal(JSON.parse(ready).state, 'active')
    assert.equal(await call('complete_project_pairing', submitted), ready)
    const other = await seal(pairing, fingerprint, secret)
    await call('complete_project_pairing', { ...submitted, packet: other.packet }, true)
    for (const value of [result.workerKey, result.leadToken, result.packet, secret]) assert(!ready.includes(value))
    const leadHeaders = { authorization: 'Bearer ' + result.leadToken }
    assert.equal((await fetch(base + '/owner/mcp', { headers: leadHeaders })).status, 401)
    const lead = await fetch(base + '/mcp/' + metadata.id, {
      method: 'POST', headers: { ...leadHeaders, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(lead.status, 200)
    assert.match(await lead.text(), /approve_plan/)
    assert.deepEqual(await registry.callbackProject(credentialHash(result.workerKey)), { id: metadata.id, repository: pairing.repository })
    const stored = await pool.query('SELECT webhook_ciphertext FROM rakazo_projects WHERE id=$1', [metadata.id])
    assert.equal(openWebhook(owner.dataKey, metadata.id, stored.rows[0].webhook_ciphertext), secret)
  })
