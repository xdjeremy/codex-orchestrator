// Fake the hosted CLI transport while exercising the real VPS worker, leases and callbacks.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

let prompt = ''
for await (const chunk of process.stdin) prompt += chunk
const match = /initialize --project (\w+) --run-id ([^ ]+) --nonce ([^ ]+) --repository ([^ ]+) --base-sha ([a-f0-9]+)/.exec(prompt)
assert.ok(match)
const [, project, runId, nonce, repository, baseSha] = match
assert.equal(repository, 'fixture/' + project)
assert.equal(process.argv[process.argv.indexOf('--env') + 1], 'env-' + project)
const key = await readFile('/handoff/' + project + '.cloud-key', 'utf8')
console.log(JSON.stringify({ type: 'thread.started', thread_id: randomUUID() }))
async function callback(name, body, token) {
  const response = await fetch('http://orchestrator-api:8787/orchestrator/worker/v1/' + name, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-orchestrator-project-key': key,
      ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 200)
  return response.json()
}
const grant = await callback('claim', { project, runId, nonce })
if (project === 'alpha') {
  const deadline = Date.now() + 90000
  while (!existsSync('/handoff/alpha.finish')) {
    assert.ok(Date.now() < deadline, 'timed out waiting for second project')
    await delay(100)
  }
}
const bytes = Buffer.from('fixture patch for ' + repository)
await callback('result', { baseSha, sha256: createHash('sha256').update(bytes).digest('hex'),
  addressedSequence: 0, checks: 'fixture check passed', summary: 'fixture patch',
  patchBase64: bytes.toString('base64') }, grant.token)
console.log(JSON.stringify({ type: 'turn.completed' }))
