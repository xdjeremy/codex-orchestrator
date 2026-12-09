// Test-only fetch adapter in the disposable Docker worker.
import { writeFileSync } from 'node:fs'
const nativeFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.hostname === 'fixture.invalid') {
    return Response.json({ ok: true, messageId: 'fixture-delivery', runId: null, seq: 1 })
  }
  if (url.hostname === 'github.com' || url.hostname.endsWith('.github.com')) {
    writeFileSync('/handoff/unexpected-github-request', url.hostname)
    throw new Error('The VPS contacted GitHub while pairing or dispatching a ticket')
  }
  return nativeFetch(input, init)
}
