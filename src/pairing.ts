import { constants, createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, privateDecrypt, randomBytes, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

export function credentialHash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export type OwnerSettings = {
  origin: string
  ownerToken: string
  dataKey: Buffer
  privateKey: KeyObject
  publicKey: string
}

export function readOwnerSettings(): OwnerSettings | undefined {
  const dir = join(process.env.API_SECRETS_DIR ?? '/run/orchestrator/api', '_onboarding')
  if (!existsSync(dir)) return undefined
  const read = (name: string) => readFileSync(join(dir, name), 'utf8').trim()
  const ownerToken = z.string().min(32).max(512).regex(/^[^\s,]+$/).parse(read('owner-token'))
  const dataKey = Buffer.from(z.string().regex(/^[a-f0-9]{64}$/).parse(read('data-key')), 'hex')
  const origin = new URL(read('origin'))
  if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/') throw new Error('Expected a Rakazo HTTPS origin')
  const privateKey = createPrivateKey(read('enrollment-private.pem'))
  if (privateKey.asymmetricKeyType !== 'rsa' || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error('Expected an RSA enrollment key of at least 2048 bits')
  }
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64')
  return { origin: origin.origin, ownerToken, dataKey, privateKey, publicKey }
}

export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
const payloadSchema = z.strictObject({
  id: z.string().min(1).max(63), challenge: z.string().min(1).max(128),
  repository: z.string().min(1).max(256), cloudEnvironment: z.string().min(1).max(200),
  rakazoWebhookUrl: z.string().min(1).max(2048), maxConcurrent: z.int().min(1).max(32),
  leadHash: digestSchema, workerHash: digestSchema, webhookSecret: z.string().min(24).max(1024),
})

function decode(value: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid encoded field')
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value) throw new Error('Noncanonical encoded field')
  return bytes
}

function decrypt(key: Buffer, iv: Buffer, sealed: Buffer, context: string): Buffer {
  if (iv.length !== 12 || sealed.length <= 16) throw new Error('Invalid encrypted fields')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(Buffer.from(context))
  decipher.setAuthTag(sealed.subarray(-16))
  return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
}

// The local form wraps one random AES key for this installation. Metadata inside the
// encrypted payload binds both credentials and the webhook secret to the owner's selection.
export function openPairing(privateKey: KeyObject, packet: string) {
  const parts = packet.split('.')
  if (parts.length !== 4 || parts[0] !== 'v1' || packet.length > 12000) throw new Error('Invalid pairing packet')
  const key = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, decode(parts[1]))
  const clear = decrypt(key, decode(parts[2]), decode(parts[3]), 'rakazo-pairing/v1')
  return payloadSchema.parse(JSON.parse(clear.toString('utf8')))
}

export function sealWebhook(key: Buffer, id: string, secret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from('rakazo-webhook/v1/' + id))
  const sealed = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final(), cipher.getAuthTag()])
  return ['v1', iv.toString('base64url'), sealed.toString('base64url')].join('.')
}

export function openWebhook(key: Buffer, id: string, ciphertext: string): string {
  const parts = ciphertext.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') throw new Error('Invalid stored webhook')
  return decrypt(key, decode(parts[1]), decode(parts[2]), 'rakazo-webhook/v1/' + id).toString('utf8')
}
