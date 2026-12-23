import { appendFileSync } from 'node:fs'
import { Pool } from 'pg'
import { unconnectedPorts } from '@process-manager/engine'
import { startWorker } from '@process-manager/worker'

/** A worker that sends an email, never hears back, and waits to be killed. */
const [url, outbox] = process.argv.slice(2) as [string, string]
const ports = unconnectedPorts()
ports.mail.reply = (_mail, { key }) => {
  appendFileSync(outbox, `${key}\n`)
  console.log('sent')
  return new Promise(() => {})
}
await startWorker(new Pool({ connectionString: url }), ports, { leaseMs: 2000 })
