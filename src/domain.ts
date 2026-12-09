import { z } from 'zod'

const id = z.string().min(1).max(120).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
const short = z.string().min(1).max(500)
const body = z.string().min(1).max(48_000)
const counter = z.int().nonnegative()
export const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
export const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const timestamp = z.iso.datetime()
export const threadIdSchema = z.uuid().transform(value => value.toLowerCase())
export const projectBindingSchema = z.strictObject({
  repository: short,
  baseBranch: short.optional(),
  cloudEnvironment: short,
})
export type ProjectBinding = z.infer<typeof projectBindingSchema>
export const checkoutSchema = z.strictObject({
  repository: z.string().max(150).regex(/^[a-z\d-]+\/[a-z\d_.-]+$/i).transform(value => value.toLowerCase()),
  baseSha: sha,
  clientToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
})
const ticketInput = z.strictObject({
  id,
  title: short,
  description: body,
  acceptance: z.array(body).min(1).max(50),
  deliverable: z.enum(['code', 'investigation']).default('code'),
  priority: z.int().min(1).max(4).default(3),
  dependsOn: z.array(id).max(100).default([]),
})
const boundedTicketInput = ticketInput.refine(ticket => Buffer.byteLength(ticket.description) + ticket.acceptance.reduce((sum, value) => sum + Buffer.byteLength(value), 0) <= 96 * 1024, 'Ticket description and acceptance must fit within 96 KiB')
const mutation = { requestId: id }
export const leadToolSchemas = {
  approve_plan: z.strictObject({ ...mutation, revision: counter, tickets: z.array(boundedTicketInput).min(1).max(200) }),
  list_work: z.strictObject({}),
  get_work: z.strictObject({ ticketId: id }),
  change_schedule: z.discriminatedUnion('action', [
    z.strictObject({ ...mutation, ticketId: id, revision: counter, action: z.enum(['pause', 'resume', 'cancel']) }),
    z.strictObject({ ...mutation, ticketId: id, revision: counter, action: z.literal('prioritize'), priority: z.int().min(1).max(4) }),
  ]),
  send_ticket_input: z.strictObject({
    ...mutation, ticketId: id, sequence: counter, text: body, questionId: id.optional(),
  }),
  get_review_evidence: z.strictObject({ ticketId: id, revision: counter.optional() }),
  record_review: z.strictObject({
    ...mutation, ticketId: id, revision: counter, sha256,
    decision: z.enum(['approve', 'request_changes']),
    feedback: body.optional(),
  }),
}

const reconciliation = { ...mutation, ticketId: id, revision: counter, detail: body.trim().min(1) }
export const reconcileDispatchSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    ...reconciliation,
    outcome: z.enum(['completed', 'failed']),
    threadId: threadIdSchema.optional(),
  }),
  z.strictObject({
    ...reconciliation,
    outcome: z.literal('not_started').describe('Use only when provider evidence confirms this dispatch did not start. A timeout, disconnect, or ambiguous rejection is insufficient.'),
  }),
])

export const callbackSchemas = {
  updates: z.strictObject({ afterSequence: counter.optional() }),
  ack: z.strictObject({ sequence: counter }),
  decision: z.strictObject({ questionId: id, question: body }),
  result: z.strictObject({
    baseSha: sha,
    sha256,
    checks: z.string().refine(value => Buffer.byteLength(value) <= 512 * 1024),
    summary: z.string().min(1).refine(value => Buffer.byteLength(value) <= 64 * 1024),
    addressedSequence: counter,
    bytes: z.int().nonnegative().max(12 * 1024 * 1024),
  }),
}
export type CallbackOperation = keyof typeof callbackSchemas
export type ResultEvidence = z.infer<typeof resultSchema> & { checks: string }
export type ResultInput = z.infer<typeof callbackSchemas.result>
const update = z.strictObject({ sequence: counter, text: body, questionId: id.optional() })
const decision = callbackSchemas.decision.extend({ runId: z.uuid() })
export const resultSchema = callbackSchemas.result.omit({ checks: true }).extend({
  repository: short.optional(),
  revision: counter, runId: z.uuid(), createdAt: timestamp, readyAt: timestamp.optional(),
})
export type StoredResult = z.infer<typeof resultSchema>
const review = z.strictObject({
  revision: counter, sha256, decision: z.enum(['approve', 'request_changes']), feedback: body.optional(), recordedAt: timestamp,
})
const jobSchema = z.strictObject({
  id: z.uuid(),
  workerId: short,
  startedSequence: counter.default(0),
  acknowledgedSequence: counter.default(0),
  observedThread: z.boolean().optional(),
  leaseToken: z.uuid(),
  expiresAt: timestamp,
  phase: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('claimed') }),
    z.object({ kind: z.literal('prepared'), baseSha: sha.optional() }),
    z.object({ kind: z.literal('dispatching'), baseSha: sha.optional() }),
  ]),
})
export type Job = z.infer<typeof jobSchema>
export const ticketSchema = ticketInput.extend({
  revision: counter,
  status: z.enum(['queued', 'running', 'paused', 'attention', 'auth_required', 'review', 'approved', 'cancelled', 'publishing', 'published', 'merged']),
  position: counter,
  threadId: threadIdSchema.optional(),
  baseSha: sha.optional(),
  repository: short.optional(),
  uncertainRunId: z.uuid().optional(),
  uncertainThreadObserved: z.boolean().optional(),
  updates: z.array(update),
  acknowledgedSequence: counter,
  decisions: z.array(decision),
  results: z.array(resultSchema),
  review: review.optional(),
  detail: body.optional(),
  attentionKind: z.enum(['dispatch_unknown', 'worker_action', 'awaiting_input']).optional(),
  job: jobSchema.optional(),
})
export type Ticket = Omit<z.infer<typeof ticketSchema>, 'job' | 'uncertainThreadObserved'>
export type StoredTicket = z.infer<typeof ticketSchema>

export const outboxSchema = z.object({
  id: z.uuid(), ticketId: id, kind: z.enum(['review', 'attention', 'decision', 'publish']),
  revision: counter, detail: z.string().min(1).max(64 * 1024), createdAt: timestamp,
  leaseToken: z.uuid().optional(), expiresAt: timestamp.optional(), doneAt: timestamp.optional(),
})
export type OutboxItem = z.infer<typeof outboxSchema>
const receipt = z.object({ requestId: id, digest: sha256, response: z.json() })
export const projectSchema = z.object({
  revision: counter.default(0),
  tickets: z.array(ticketSchema),
  receipts: z.array(receipt),
  outbox: z.array(outboxSchema),
})
export type ProjectState = z.infer<typeof projectSchema>

export interface Claim {
  projectId: string
  ticket: Ticket
  jobId: string
  leaseToken: string
  expiresAt: string
}
export type ClaimIdentity = Pick<Claim, 'projectId' | 'jobId' | 'leaseToken'>
export type Settled = { outcome: 'completed' | 'failed' | 'attention' | 'unknown' | 'auth_required'; detail: string }
