import { Pool } from 'pg'
import { unconnectedPorts } from '@process-manager/engine'
import { startWorker } from './worker.ts'

const connectionString = process.env.DATABASE_URL
if (!connectionString) {
  console.error('Set DATABASE_URL to the address of a PostgreSQL database.')
  process.exit(1)
}

const pool = new Pool({ connectionString, max: 20 })
// Mailboxes, AI providers and other connections do not exist yet, so a step that needs one goes to a person.
const worker = await startWorker(pool, unconnectedPorts())
console.log('The worker is running.')

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await worker.stop()
    await pool.end()
  })
}
