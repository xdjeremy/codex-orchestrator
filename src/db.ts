import { readFile, readdir } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { Pool, type PoolClient } from 'pg'

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export async function migrate(pool: Pool): Promise<void> {
  const directory = new URL('../migrations/', import.meta.url)
  const files = (await readdir(directory)).filter(file => /^\d+_[\w]+\.sql$/.test(file)).sort()
  await transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('rakazo-migrations'))")
    await client.query('CREATE TABLE IF NOT EXISTS rakazo_migrations (file text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    for (const file of files) {
      const applied = await client.query('SELECT 1 FROM rakazo_migrations WHERE file = $1', [file])
      if (applied.rowCount) continue
      await client.query(await readFile(new URL(file, directory), 'utf8'))
      await client.query('INSERT INTO rakazo_migrations (file) VALUES ($1)', [file])
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const pool = new Pool({ connectionString: process.env.DATABASE_URL })
  try {
    await migrate(pool)
  } finally {
    await pool.end()
  }
}
