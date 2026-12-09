import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const maxPatchBytes = 12 * 1024 * 1024
export class Artifacts {
  constructor(private readonly root: string) {}
  private directory(project: string, sha: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(project) || !/^[a-f0-9]{64}$/.test(sha)) throw new Error('Invalid artifact identifier')
    return join(this.root, project, sha.slice(0, 2))
  }
  async put(project: string, sha: string, data: Buffer) {
    const directory = this.directory(project, sha)
    if (data.length > maxPatchBytes || createHash('sha256').update(data).digest('hex') !== sha) throw new Error('Artifact checksum mismatch')
    await mkdir(directory, { recursive: true })
    const temp = join(directory, randomUUID() + '.tmp')
    const handle = await open(temp, 'wx', 0o600)
    try {
      try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
      await rename(temp, join(directory, sha))
      const dir = await open(directory, 'r')
      try { await dir.sync() } finally { await dir.close() }
    } finally { await rm(temp, { force: true }) }
  }
  async get(project: string, sha: string) {
    const data = await readFile(join(this.directory(project, sha), sha))
    if (createHash('sha256').update(data).digest('hex') !== sha) throw new Error('Stored artifact failed checksum verification')
    return data
  }
}
