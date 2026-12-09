import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { pathToFileURL } from 'node:url'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { Pool } from 'pg'
import { z } from 'zod'
import { Engine, EngineError, leadToolSchemas } from './engine.js'
import { checkoutSchema } from './domain.js'
import { Artifacts, maxPatchBytes } from './artifacts.js'
import { credentialHash, readOwnerSettings, type OwnerSettings } from './pairing.js'
import { ProjectRegistry } from './registry.js'
import { ownerHandler } from './onboarding.js'
import { apiProjects, log, numberSetting, type ApiProject } from './config.js'

const descriptions: Record<keyof typeof leadToolSchemas, string> = {
  approve_plan: 'Authorize a complete project plan using the current plan revision. The scheduler dispatches ready tickets.',
  list_work: 'View project plan revision, tickets, readiness and execution state.',
  get_work: 'Inspect a ticket, its dependencies, Cloud thread, pending decisions and instruction acknowledgements.',
  change_schedule: 'Pause, resume, cancel, or change priority at the current ticket revision.',
  send_ticket_input: 'Queue a correction or answer a specific open question using the current instruction sequence.',
  get_review_evidence: 'Read the immutable patch and verification output for a ticket revision. Page the patch by byte offset.',
  record_review: 'Approve an exact evidence revision and SHA-256, or request changes with feedback.',
}
const evidenceSchema = leadToolSchemas.get_review_evidence.extend({
  offset: z.int().nonnegative().default(0), limit: z.int().min(1).max(131072).default(32768),
})
const claimIdentity = z.strictObject({ project: z.string(), runId: z.uuid(), nonce: z.string().max(256) })
const claimBody = z.union([claimIdentity.extend(checkoutSchema.shape), claimIdentity])
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
function safeError(error: unknown): [number, string] {
  if (error instanceof HttpError) return [error.status, error.message]
  if (error instanceof EngineError) return [({ not_found: 404, conflict: 409, unauthorized: 401, invalid: 400 })[error.code], error.message]
  if (error instanceof z.ZodError || error instanceof SyntaxError) return [400, 'Invalid arguments or JSON']
  return [500, 'Internal service error']
}
function equal(left: string, right: string) {
  const hash = (text: string) => createHash('sha256').update(text).digest()
  return timingSafeEqual(hash(left), hash(right))
}
function bearer(req: IncomingMessage) {
  return /^Bearer ([^\s,]{1,4096})$/i.exec(req.headers.authorization ?? '')?.[1] ?? ''
}
async function jsonBody(req: IncomingMessage, limit: number) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw new HttpError(415, 'Expected application/json')
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, 'Body too large')
  let bytes = 0
  const parts: Buffer[] = []
  for await (const part of req) {
    bytes += part.length
    if (bytes > limit) throw new HttpError(413, 'Body too large')
    parts.push(Buffer.from(part))
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown
}
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}
function leadHandler(projectId: string, engine: Engine, artifacts: Artifacts) {
  return toNodeHandler(createMcpHandler(() => {
    const server = new McpServer({ name: 'rakazo-orchestrator', version: '0.3.0' })
    for (const name of Object.keys(leadToolSchemas) as (keyof typeof leadToolSchemas)[]) {
      const schema = name === 'get_review_evidence' ? evidenceSchema : leadToolSchemas[name]
      server.registerTool(name, { description: descriptions[name], inputSchema: schema }, async (args: Record<string, unknown>) => {
        try {
          let result: unknown
          if (name === 'get_review_evidence') {
            const { offset, limit, ...query } = evidenceSchema.parse(args)
            const metadata = z.looseObject({ sha256: z.string() }).parse(await engine.lead(projectId, name, query))
            const patch = await artifacts.get(projectId, metadata.sha256)
            if (offset > patch.length) throw new HttpError(400, 'Offset exceeds patch length')
            const slice = patch.subarray(offset, offset + limit)
            result = { ...metadata, offset, nextOffset: offset + slice.length < patch.length ? offset + slice.length : null,
              patchText: slice.toString('utf8'), patchBase64: slice.toString('base64') }
          } else result = await engine.lead(projectId, name, args)
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] }
        } catch (error) {
          const [status, message] = safeError(error)
          log('tool_failed', { project: projectId, tool: name, status })
          return { isError: true, content: [{ type: 'text' as const, text: message }] }
        }
      })
    }
    return server
  }, { responseMode: 'json', legacy: 'stateless', maxRequestBodySize: 2 * 1024 * 1024 }))
}
export function makeListeners(pool: Pool, engine: Engine, projects: ApiProject[], artifacts: Artifacts, owner?: OwnerSettings) {
  const registry = new ProjectRegistry(pool)
  const ownerMcp = owner && ownerHandler(registry, owner, projects)
  const handlers = new Map<string, ReturnType<typeof leadHandler>>()
  const api = createServer(async (req, res) => {
    try {
      if (req.headers.origin) throw new HttpError(403, 'Server-to-server access required')
      if (req.method === 'GET' && req.url === '/health') {
        await pool.query('SELECT 1')
        return json(res, 200, { ok: true })
      }
      const token = bearer(req)
      if (req.url === '/owner/mcp' && owner && ownerMcp) {
        if (!equal(token, owner.ownerToken)) throw new HttpError(401, 'Invalid owner credential')
        return await ownerMcp(req, res)
      }
      const id = /^\/mcp\/([a-z0-9-]+)$/.exec(req.url ?? '')?.[1]
      if (!id) throw new HttpError(404, 'Unknown route')
      const project = projects.find(p => p.id === id)
      const authorized = token && (project ? equal(token, project.leadToken) : await registry.authorizeLead(id, credentialHash(token)))
      if (!authorized) throw new HttpError(401, 'Invalid lead credential')
      let handler = handlers.get(id)
      if (!handler) {
        handler = leadHandler(id, engine, artifacts)
        handlers.set(id, handler)
      }
      await handler(req, res)
    } catch (error) { const [code, message] = safeError(error); if (!res.headersSent) json(res, code, { error: message }); else res.end() }
  })
  const callbacks = createServer(async (req, res) => {
    let projectId: string | undefined
    try {
      const match = /^\/orchestrator\/worker\/v1\/(claim|updates|ack|decision|result)$/.exec(req.url ?? '')
      if (!match) throw new HttpError(404, 'Unknown route')
      if (req.method !== 'POST') throw new HttpError(405, 'POST required')
      const key = req.headers['x-orchestrator-project-key']
      const project = typeof key === 'string' && key.length > 0 && key.length <= 4096 &&
        (projects.find(p => equal(key, p.workerKey)) ?? await registry.callbackProject(credentialHash(key)))
      if (!project) throw new HttpError(401, 'Invalid worker credential')
      projectId = project.id
      const op = match[1] as 'claim' | 'updates' | 'ack' | 'decision' | 'result'
      if (op === 'claim') {
        const body = claimBody.parse(await jsonBody(req, 2048))
        if (body.project !== project.id) throw new HttpError(401, 'Invalid worker credential')
        const { project: _id, runId, nonce, ...checkout } = body
        const grant = await engine.claimGrant(project.id, runId, nonce, 'repository' in checkout ? checkout : undefined)
        return json(res, 200, { ...grant, repository: project.repository })
      }
      const token = bearer(req)
      await engine.verifyGrant(project.id, token)
      let input = await jsonBody(req, op === 'result' ? 18 * 1024 * 1024 : 128 * 1024)
      let persistResult: (() => Promise<void>) | undefined
      if (op === 'result') {
        const { patchBase64, ...metadata } = z.strictObject({
          baseSha: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/), checks: z.string(),
          summary: z.string().min(1), addressedSequence: z.int().nonnegative(), patchBase64: z.string().max(4 * Math.ceil(maxPatchBytes / 3)),
        }).parse(input)
        if (Buffer.byteLength(metadata.checks) > 524288 || Buffer.byteLength(metadata.summary) > 65536) throw new HttpError(413, 'Checks or summary too large')
        const patch = Buffer.from(patchBase64, 'base64')
        if (patch.toString('base64') !== patchBase64 || createHash('sha256').update(patch).digest('hex') !== metadata.sha256)
          throw new HttpError(400, 'Invalid patch encoding or checksum')
        persistResult = () => artifacts.put(project.id, metadata.sha256, patch)
        input = { ...metadata, bytes: patch.length }
      }
      json(res, 200, await engine.callback(project.id, token, op, input, persistResult))
    } catch (error) {
      const [code, message] = safeError(error)
      log('callback_failed', { status: code, ...(projectId ? { project: projectId } : {}) })
      json(res, code, { error: message })
    }
  })
  return { api, callbacks }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  const engine = new Engine(pool)
  const projects = apiProjects()
  for (const p of projects) await engine.registerProject(p.id, { repository: p.repository, baseBranch: p.baseBranch, cloudEnvironment: p.cloudEnvironment })
  const { api, callbacks } = makeListeners(pool, engine, projects, new Artifacts(process.env.ARTIFACT_DIR ?? '/var/lib/orchestrator/artifacts'), readOwnerSettings())
  api.listen(numberSetting('MCP_PORT', 8080), '0.0.0.0')
  callbacks.listen(numberSetting('CALLBACK_PORT', 8787), '0.0.0.0')
  log('api_started', { projects: projects.length })
  async function stop() { await Promise.all([api, callbacks].map(s => new Promise<void>(resolve => s.close(() => resolve())))); await pool.end() }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
