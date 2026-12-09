import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const project = z.strictObject({
  id: slug,
  repository: z.string().regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i).refine(value => !/\/\.{1,2}$/.test(value)),
  baseBranch: z.string().min(1).optional(),
  cloudEnvironment: z.string().min(1).max(200),
  maxConcurrent: z.int().min(1).max(32).default(1),
  rakazoWebhookUrl: z.url({ protocol: /^https$/ }),
})
// v0.1 file bindings may still contain the old GitHub App identifiers. Ignore them.
const projectFileEntry = project.extend({ githubAppId: z.string().optional(), githubInstallationId: z.string().optional() })
  .transform(({ githubAppId: _app, githubInstallationId: _installation, ...config }) => config)
export type Project = z.infer<typeof project>
export type ApiProject = Project & { leadToken: string; workerKey: string }
export type WorkerProject = Project & { webhookSecret: string }
function projects(): Project[] {
  const all = z.array(projectFileEntry).parse(JSON.parse(readFileSync(process.env.PROJECTS_FILE ?? '/config/projects.json', 'utf8')))
  if (new Set(all.map(p => p.id)).size !== all.length) throw new Error('Duplicate project id')
  return all
}
function secret(dir: string, id: string, key: string) {
  const value = readFileSync(join(dir, id, key), 'utf8').trim()
  if (value.length < 24) throw new Error('Missing or short secret for ' + id + '/' + key)
  return value
}
export function apiProjects(): ApiProject[] {
  const dir = process.env.API_SECRETS_DIR ?? '/run/orchestrator/api'
  const all = projects().map(p => ({ ...p, leadToken: secret(dir, p.id, 'lead-token'), workerKey: secret(dir, p.id, 'worker-key') }))
  if (new Set(all.flatMap(p => [p.leadToken, p.workerKey])).size !== all.length * 2) throw new Error('Every project and role requires a distinct token')
  return all
}
export function workerProjects(): WorkerProject[] {
  const dir = process.env.WORKER_SECRETS_DIR ?? '/run/orchestrator/worker'
  return projects().map(p => ({ ...p, webhookSecret: secret(dir, p.id, 'webhook-secret') }))
}
export function onboardingDataKey(): Buffer {
  const dir = join(process.env.WORKER_SECRETS_DIR ?? '/run/orchestrator/worker', '_onboarding')
  const hex = z.string().regex(/^[a-f0-9]{64}$/).parse(readFileSync(join(dir, 'data-key'), 'utf8').trim())
  return Buffer.from(hex, 'hex')
}
export function numberSetting(name: string, fallback: number, min = 1, max = 65535): number {
  return z.coerce.number().int().min(min).max(max).parse(process.env[name] ?? fallback)
}
export function log(event: string, fields: Record<string, string | number | boolean> = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }))
}
