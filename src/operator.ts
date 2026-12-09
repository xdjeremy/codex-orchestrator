import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { Engine, reconcileDispatchSchema } from './engine.js'

const [command, project, file] = process.argv.slice(2)
if (!project || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project) || !['status', 'reconcile', 'maintenance'].includes(command)) {
  throw new Error('Usage: node dist/operator.js status PROJECT | reconcile PROJECT FILE (use - for stdin) | maintenance on|status|off')
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
try {
  const engine = new Engine(pool)
  if (command === 'maintenance') {
    if (file || (project !== 'on' && project !== 'status' && project !== 'off')) {
      throw new Error('Usage: node dist/operator.js maintenance on|status|off')
    }
    console.log(JSON.stringify(await engine.maintenance(project)))
  } else if (command === 'status') {
    const result = await pool.query(`SELECT item->>'kind' AS kind, count(*)::int AS pending FROM rakazo_projects,
      LATERAL jsonb_array_elements(state->'outbox') AS item WHERE id = $1 AND NOT item ? 'doneAt' GROUP BY kind`, [project])
    console.log(JSON.stringify({ plan: await engine.lead(project, 'list_work', {}), pendingDeliveries: result.rows }, null, 2))
  } else {
    if (!file) throw new Error('Supply the reconciliation decision JSON file')
    let raw: string
    if (file === '-') {
      const parts: Buffer[] = []
      let count = 0
      for await (const part of process.stdin) { count += part.length; if (count > 65536) throw new Error('Input too large'); parts.push(Buffer.from(part)) }
      raw = Buffer.concat(parts).toString('utf8')
    } else raw = await readFile(file, 'utf8')
    const decision = reconcileDispatchSchema.parse(JSON.parse(raw))
    console.log(JSON.stringify(await engine.reconcileDispatch(project, decision), null, 2))
  }
} finally { await pool.end() }
