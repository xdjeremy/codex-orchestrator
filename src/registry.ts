import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import { transaction } from './db.js'
import { EngineError } from './engine.js'

export const registrationSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  repository: z.string().max(150).regex(/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i)
    .refine(s => !/\/\.{1,2}$/.test(s)).transform(s => s.toLowerCase()),
  cloudEnvironment: z.string().trim().min(1).max(200).regex(/^(?!-)[^\s\x00-\x1f\x7f]+$/),
  maxConcurrent: z.int().min(1).max(32).default(1),
  rakazoWebhookUrl: z.url({ protocol: /^https$/ }).max(2048),
})
export type Registration = z.output<typeof registrationSchema>
export type RegistrationStatus = Registration & {
  challenge: string
  state: 'awaiting_credentials' | 'checking_repository' | 'needs_attention' | 'active'
  baseBranch: string | null
  detail: string | null
}
type Row = {
  registration: Registration
  challenge: string
  packet: string | null
  branch: string | null
  detail: string | null
}
const statusColumns = `registration, enrollment_challenge AS challenge, enrollment_packet AS packet,
  binding->>'baseBranch' AS branch, registration_error AS detail`
function statusOf(row: Row): RegistrationStatus {
  const state = row.branch ? 'active' : !row.packet ? 'awaiting_credentials' : row.detail ? 'needs_attention' : 'checking_repository'
  return { ...row.registration, challenge: row.challenge, baseBranch: row.branch, state, detail: row.detail }
}

const hash = z.string().regex(/^[a-f\d]{64}$/)
const credentialsSchema = z.strictObject({
  leadHash: hash, workerHash: hash, packetHash: hash, webhookCiphertext: z.string().min(1).max(65536),
})
export type RegistrationCheck = { registration: Registration; token: string; challenge: string; webhookCiphertext: string }
export type ActiveRegistration = Registration & { baseBranch: string; webhookCiphertext: string }

export class ProjectRegistry {
  constructor(private readonly pool: Pool) {}

  async prepare(input: z.input<typeof registrationSchema>): Promise<RegistrationStatus> {
    const spec = registrationSchema.parse(input)
    return transaction(this.pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('rakazo-enrollment'),hashtext($1))", [spec.cloudEnvironment])
      const other = await client.query(
        `SELECT 1 FROM rakazo_projects WHERE id<>$1 AND
         (binding->>'cloudEnvironment'=$2 OR registration->>'cloudEnvironment'=$2) LIMIT 1`, [spec.id, spec.cloudEnvironment])
      if (other.rowCount) throw new EngineError('conflict', 'Cloud environment already belongs to another project')
      const { rows } = await client.query<Row>(
        `INSERT INTO rakazo_projects (id, registration, enrollment_challenge) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET registration = EXCLUDED.registration
         WHERE rakazo_projects.registration = EXCLUDED.registration
         RETURNING ${statusColumns}`, [spec.id, spec, randomUUID()])
      if (!rows[0]) throw new EngineError('conflict', 'Project ID already belongs to another binding')
      return statusOf(rows[0])
    })
  }

  async status(id: string): Promise<RegistrationStatus | null> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${statusColumns} FROM rakazo_projects WHERE id=$1 AND registration IS NOT NULL`, [id])
    return rows[0] ? statusOf(rows[0]) : null
  }

  async complete(id: string, challenge: string, credentials: z.infer<typeof credentialsSchema>): Promise<RegistrationStatus> {
    const { leadHash, workerHash, webhookCiphertext, packetHash } = credentialsSchema.parse(credentials)
    if (leadHash === workerHash) throw new EngineError('invalid', 'Separate lead and worker credentials are required')
    return transaction(this.pool, async client => {
      const { rows } = await client.query<Row>(
        `SELECT ${statusColumns} FROM rakazo_projects WHERE id=$1 AND registration IS NOT NULL FOR UPDATE`, [id])
      const row = rows[0]
      if (!row || row.challenge !== challenge) throw new EngineError('invalid', 'Registration challenge does not match')
      if (row.packet === packetHash) return statusOf(row)
      if (row.packet) throw new EngineError('conflict', 'Credentials have already been paired')
      const keys = await client.query(
        `INSERT INTO rakazo_connection_keys (project_id,role,digest) VALUES ($1,'lead',$2),($1,'worker',$3)
         ON CONFLICT DO NOTHING`, [id, leadHash, workerHash])
      if (keys.rowCount !== 2) throw new EngineError('conflict', 'Credentials already in use')
      const updated = await client.query<Row>(
        `UPDATE rakazo_projects SET enrollment_packet=$2, webhook_ciphertext=$3, next_registration_check=now()
         WHERE id=$1 RETURNING ${statusColumns}`, [id, packetHash, webhookCiphertext])
      return statusOf(updated.rows[0])
    })
  }

  async discardPending(id: string, challenge: string): Promise<{ discarded: boolean }> {
    return transaction(this.pool, async client => {
      const { rows } = await client.query(
        `SELECT enrollment_challenge, binding IS NOT NULL AS active, state->'tickets' <> '[]'::jsonb AS has_tickets
         FROM rakazo_projects WHERE id=$1 FOR UPDATE`, [id])
      const row = rows[0]
      if (!row) return { discarded: false }
      if (row.enrollment_challenge !== challenge || row.active || row.has_tickets) {
        throw new EngineError('conflict', 'Only the matching pending enrollment can be discarded')
      }
      await client.query('DELETE FROM rakazo_projects WHERE id=$1', [id])
      return { discarded: true }
    })
  }

  async authorizeLead(id: string, digest: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM rakazo_connection_keys k JOIN rakazo_projects p ON p.id=k.project_id
       WHERE k.digest=$1 AND k.role='lead' AND p.id=$2 AND p.binding IS NOT NULL`, [digest, id])
    return result.rowCount === 1
  }

  async callbackProject(digest: string): Promise<{ id: string; repository: string } | null> {
    const { rows } = await this.pool.query<{ id: string; repository: string }>(
      `SELECT p.id, p.binding->>'repository' AS repository FROM rakazo_connection_keys k
       JOIN rakazo_projects p ON p.id=k.project_id WHERE k.digest=$1 AND k.role='worker' AND p.binding IS NOT NULL`, [digest])
    return rows[0] ?? null
  }

  async claimCheck(): Promise<RegistrationCheck | null> {
    const token = randomUUID()
    const { rows } = await this.pool.query<{ registration: Registration; challenge: string; webhookCiphertext: string }>(
      `UPDATE rakazo_projects SET registration_check_token=$1, next_registration_check=now()+interval '3 minutes'
       WHERE id=(SELECT id FROM rakazo_projects WHERE registration IS NOT NULL AND binding IS NULL
         AND enrollment_packet IS NOT NULL AND next_registration_check<=now()
         ORDER BY next_registration_check, id LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING registration, enrollment_challenge AS challenge, webhook_ciphertext AS "webhookCiphertext"`, [token])
    return rows[0] ? { ...rows[0], token } : null
  }

  async activate(check: RegistrationCheck, baseBranch: string): Promise<void> {
    await this.pool.query(
      `UPDATE rakazo_projects SET binding=jsonb_build_object('repository',registration->'repository',
         'baseBranch',$3::text,'cloudEnvironment',registration->'cloudEnvironment'),
         registration_error=NULL, registration_check_token=NULL, next_registration_check=NULL
       WHERE id=$1 AND registration_check_token=$2 AND enrollment_challenge=$4 AND binding IS NULL`,
      [check.registration.id, check.token, baseBranch, check.challenge])
  }

  async retryCheck(check: RegistrationCheck, detail: string): Promise<void> {
    await this.pool.query(
      `UPDATE rakazo_projects SET registration_error=$3, next_registration_check=now()+interval '60 seconds',
       registration_check_token=NULL WHERE id=$1 AND registration_check_token=$2 AND enrollment_challenge=$4 AND binding IS NULL`,
      [check.registration.id, check.token, detail, check.challenge])
  }

  async active(): Promise<ActiveRegistration[]> {
    const { rows } = await this.pool.query<{registration: Registration; baseBranch: string; webhookCiphertext: string}>(
      `SELECT registration,binding->>'baseBranch' AS "baseBranch",webhook_ciphertext AS "webhookCiphertext"
       FROM rakazo_projects WHERE registration IS NOT NULL AND binding IS NOT NULL ORDER BY id`)
    return rows.map(({ registration, baseBranch, webhookCiphertext }) => ({ ...registration, baseBranch, webhookCiphertext }))
  }
}
