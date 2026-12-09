// Test-only fetch adapter in the disposable Docker worker.
const nativeFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.hostname === 'fixture.invalid') {
    return Response.json({ ok: true, messageId: 'fixture-delivery', runId: null, seq: 1 })
  }
  if (url.hostname !== 'api.github.com') return nativeFetch(input, init)
  if (url.pathname === '/app/installations/42/access_tokens') return Response.json({ token: 'fixture-installation' })
  const match = /^\/repos\/fixture\/(alpha|bravo)(.*)$/.exec(url.pathname)
  if (!match) return new Response(null, { status: 404 })
  const [, id, suffix] = match
  const sha = (id === 'alpha' ? 'a' : 'b').repeat(40)
  if (suffix === '/installation') return Response.json({ id: 42 })
  if (!suffix) return Response.json({ full_name: 'fixture/' + id, default_branch: 'trunk' })
  if (suffix === '/git/ref/heads/trunk') {
    return Response.json({ ref: 'refs/heads/trunk', object: { type: 'commit', sha } })
  }
  if (suffix.startsWith('/contents/') && url.searchParams.get('ref') === sha) {
    const path = suffix.slice('/contents/'.length)
    const contents = path === '.rakazo/pstack.lock' ? 'dd13d7a8dd3fce3f477e57ecdd2e75775c8adbd4\n' : 'fixture file\n'
    return Response.json({ type: 'file', path, encoding: 'base64', content: Buffer.from(contents).toString('base64') })
  }
  return new Response(null, { status: 404 })
}
