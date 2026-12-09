import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
const project = z.strictObject({
  id: slug,
  repository: z.string().regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/),
  baseBranch: z.string().min(1),
  cloudEnvironment: z.string().min(1).max(200),
  maxConcurrent: z.int().min(1).max(32).default(1),
  githubAppId: z.string().min(1),
  githubInstallationId: z.string().regex(/^[1-9]\d*$/),
  rakazoWebhookUrl: z.url({ protocol: /^https$/ }),
})
export type Project = z.infer<typeof project>
export type ApiProject = Project & { leadToken: string; workerKey: string }
export type WorkerProject = Project & { privateKey: string; webhookSecret: string }
function projects(): Project[] {
  const all = z.array(project).parse(JSON.parse(readFileSync(process.env.PROJECTS_FILE ?? '/config/projects.json', 'utf8')))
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
  return projects().map(p => ({ ...p, privateKey: secret(dir, p.id, 'github.pem'), webhookSecret: secret(dir, p.id, 'webhook-secret') }))
}
export function onboardingProfile() {
  const dir = join(process.env.WORKER_SECRETS_DIR ?? '/run/orchestrator/worker', '_onboarding')
  const github = z.strictObject({
    githubAppId: project.shape.githubAppId,
    githubInstallationId: project.shape.githubInstallationId,
  }).parse(JSON.parse(readFileSync(join(dir, 'github-profile.json'), 'utf8')))
  const hex = z.string().regex(/^[a-f0-9]{64}$/).parse(readFileSync(join(dir, 'data-key'), 'utf8').trim())
  return { ...github, privateKey: readFileSync(join(dir, 'github.pem'), 'utf8'), dataKey: Buffer.from(hex, 'hex') }
}
export function numberSetting(name: string, fallback: number, min = 1, max = 65535): number {
  return z.coerce.number().int().min(min).max(max).parse(process.env[name] ?? fallback)
}
export function log(event: string, fields: Record<string, string | number | boolean> = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }))
}
