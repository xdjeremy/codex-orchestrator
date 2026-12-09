import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { EngineError } from './engine.js'
import { credentialHash, openPairing, sealWebhook, type OwnerSettings } from './pairing.js'
import { ProjectRegistry, registrationSchema } from './registry.js'
import { log, type ApiProject } from './config.js'

const pairingUri = 'ui://rakazo-orchestrator/pair-project.html'
const pairingMime = 'text/html;profile=mcp-app'

const lookup = z.strictObject({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) })
const completion = lookup.extend({ packet: z.string().min(1).max(12000) })

function validWebhook(value: string, origin: string) {
  const url = new URL(value)
  return url.origin === origin && value === origin + url.pathname &&
    /^\/api\/v1\/bots\/[a-zA-Z0-9_-]+\/webhook$/.test(url.pathname)
}

export function ownerHandler(registry: ProjectRegistry, settings: OwnerSettings, legacy: ApiProject[]) {
  const pairingPage = readFileSync(new URL('../deploy/pair-project.html', import.meta.url), 'utf8')
  const reserved = new Set([credentialHash(settings.ownerToken), ...legacy.flatMap(project =>
    [credentialHash(project.leadToken), credentialHash(project.workerKey)])])
  function reply(run: () => Promise<unknown>) {
    return run().then(result => ({ content: [{ type: 'text' as const, text: JSON.stringify(result) }] }))
      .catch((error: unknown) => {
        const message = error instanceof EngineError ? error.message : 'Could not complete the project setup request.'
        log('owner_tool_failed', { kind: error instanceof EngineError ? error.code : 'internal' })
        return { isError: true, content: [{ type: 'text' as const, text: message }] }
      })
  }
  return toNodeHandler(createMcpHandler(() => {
    const server = new McpServer({ name: 'rakazo-orchestrator-owner', version: '0.3.0' })
    server.registerResource('project-pairing', pairingUri, {
      title: 'Pair a Rakazo project', mimeType: pairingMime,
    }, () => ({ contents: [{
      uri: pairingUri, mimeType: pairingMime, text: pairingPage,
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
    }] }))
    server.registerTool('prepare_project', {
      _meta: { ui: { resourceUri: pairingUri } },
      description: 'Register the project repository, saved Cloud environment, concurrency and Rakazo webhook. Show the private pairing form and return its public registration JSON.',
      inputSchema: registrationSchema,
    }, args => reply(async () => {
      if (!validWebhook(args.rakazoWebhookUrl, settings.origin)) throw new EngineError('invalid', 'Use a bot webhook URL on the configured Rakazo origin.')
      if (legacy.some(p => p.id === args.id)) throw new EngineError('conflict', 'This project already belongs to a file-based binding.')
      const project = await registry.prepare(args)
      if (project.state !== 'awaiting_credentials') return { project }
      const { id, repository, cloudEnvironment, maxConcurrent, rakazoWebhookUrl, challenge } = project
      return { project, pairing: { id, repository, cloudEnvironment, maxConcurrent, rakazoWebhookUrl, challenge, publicKey: settings.publicKey } }
    }))
    server.registerTool('get_project_setup', {
      description: 'Read the expected repository, saved Cloud environment ID and project pairing state. Active means ready to dispatch. The Cloud worker checks its checkout when a ticket starts.',
      inputSchema: lookup,
    }, ({ id }) => reply(async () => {
      const project = await registry.status(id)
      if (!project) throw new EngineError('not_found', 'No owner registration for this project.')
      return project
    }))
    server.registerTool('discard_pending_project', {
      description: 'Discard an unfinished registration using its current challenge so the owner can correct its metadata.',
      inputSchema: lookup.extend({ challenge: z.uuid() }),
    }, ({ id, challenge }) => reply(() => registry.discardPending(id, challenge)))
    server.registerTool('complete_project_pairing', {
      description: 'Activate this project for dispatch to its existing Cloud environment with the sealed pairing packet. Supply the same packet on retry.',
      inputSchema: completion,
    }, ({ id, packet }) => reply(async () => {
      const project = await registry.status(id)
      if (!project) throw new EngineError('not_found', 'No owner registration for this project.')
      let credentials
      try { credentials = openPairing(settings.privateKey, packet) }
      catch { throw new EngineError('invalid', 'Invalid pairing packet for this installation.') }
      if (credentials.id !== id || credentials.challenge !== project.challenge ||
          credentials.repository !== project.repository || credentials.cloudEnvironment !== project.cloudEnvironment ||
          credentials.maxConcurrent !== project.maxConcurrent || credentials.rakazoWebhookUrl !== project.rakazoWebhookUrl) {
        throw new EngineError('conflict', 'Pairing packet belongs to a different project registration.')
      }
      if (credentials.leadHash === credentials.workerHash || reserved.has(credentials.leadHash) || reserved.has(credentials.workerHash)) {
        throw new EngineError('conflict', 'Generate distinct new project credentials.')
      }
      return registry.complete(id, project.challenge, {
        leadHash: credentials.leadHash, workerHash: credentials.workerHash, packetHash: credentialHash(packet),
        webhookCiphertext: sealWebhook(settings.dataKey, id, credentials.webhookSecret),
      })
    }))
    return server
  }, { responseMode: 'json', legacy: 'stateless', maxRequestBodySize: 32 * 1024 }))
}
