// Fake the hosted CLI transport while exercising the real VPS worker, leases and callbacks.
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

let prompt = ''
for await (const chunk of process.stdin) prompt += chunk
const match = /initialize --project (\w+) --run-id (\S+) --nonce (\S+) --repository (\S+)/.exec(prompt)
assert.ok(match)
const [, project, runId, nonce, repository] = match
assert.ok(!prompt.includes('--base-sha'), 'A fresh Cloud checkout supplies its own base')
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
const checkout = await mkdtemp('/tmp/disposable-checkout-')
const git = (...args) => execFileSync('git', ['-C', checkout, ...args])
git('init', '-q', '-b', 'trial-branch')
await writeFile(checkout + '/README.md', repository + '\n')
git('add', 'README.md')
git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'trial base')
const baseSha = git('rev-parse', 'HEAD').toString().trim()
await writeFile('/handoff/' + project + '.base', baseSha)
const grant = await callback('claim', { project, runId, nonce, repository, baseSha })
assert.equal(grant.baseSha, baseSha)
assert.equal(grant.repository, repository)
if (project === 'alpha') {
  const deadline = Date.now() + 90000
  while (!existsSync('/handoff/alpha.finish')) {
    assert.ok(Date.now() < deadline, 'timed out waiting for second project')
    await delay(100)
  }
}
await writeFile(checkout + '/smoke-note.txt', 'Trial for ' + repository + '\n')
git('add', 'smoke-note.txt')
const bytes = git('diff', '--binary', '--full-index', '--cached', baseSha)
await callback('result', { baseSha, sha256: createHash('sha256').update(bytes).digest('hex'),
  addressedSequence: 0, checks: 'fixture check passed', summary: 'fixture patch',
  patchBase64: bytes.toString('base64') }, grant.token)
console.log(JSON.stringify({ type: 'turn.completed' }))
