import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { unconnectedPorts } from '@process-manager/engine'
import { startWorker } from '@process-manager/worker'
import { createDatabase, email, flow, Setup, type Database } from './support.ts'

/** The real worker process, with its job queue. */

let database: Database
beforeAll(async () => { database = await createDatabase() })
afterAll(() => database.drop())

test('jobs carry a run through a wait and its deadline', async () => {
  const setup = new Setup(database)
  const worker = await startWorker(database.pool, setup.world.ports)
  await setup.publish(flow(`
  first: { type: action, action: ledger.book, next: pause }
  pause: { type: wait, for: email_reply, from: $.trigger.email.from, timeout: PT1S, next: done, on_timeout: late }
  late: { type: end, outcome: late }`))
  const { runId } = await worker.runs.startFromEmail('sample', email())
  await vi.waitFor(async () => expect(await setup.run(runId)).toMatchObject({ state: 'completed', outcome: 'late' }),
    { timeout: 20_000, interval: 200 })
  await worker.stop()
})

test('after kill -9 in the middle of sending, another worker finishes without a second email', async () => {
  const setup = new Setup(database)
  await setup.publish(flow('  first: { type: action, action: email.reply, input: { template: templates/hello.md }, next: done }'))
  const id = await setup.start('sample')
  const outbox = join(await mkdtemp(join(tmpdir(), 'outbox-')), 'sent.txt')
  const slow = spawn(process.execPath, [new URL('slow-worker.ts', import.meta.url).pathname, database.url, outbox],
    { stdio: ['ignore', 'pipe', 'inherit'] })
  // The run was made without a job, so this also shows that the sweeper finds it.
  await database.pool.query(`UPDATE run SET ready_at = now() - interval '1 minute' WHERE id = $1`, [id])
  await once(slow.stdout, 'data')
  slow.kill('SIGKILL')
  await once(slow, 'exit')

  const ports = unconnectedPorts()
  const reply = vi.fn(async () => ({ messageId: '<second@fake>' }))
  ports.mail = {
    reply,
    lookup: async ({ key }) => (await readFile(outbox, 'utf8')).split('\n').includes(key)
      ? { status: 'done', result: { messageId: '<first@fake>' } } : { status: 'not_done' },
  }
  const worker = await startWorker(database.pool, ports, { leaseMs: 2000, sweepSeconds: 1 })
  await vi.waitFor(async () => expect((await setup.run(id)).state).toBe('completed'), { timeout: 20_000, interval: 200 })
  await worker.stop()
  expect(reply).not.toHaveBeenCalled()
  expect((await setup.steps(id)).map((step) => [step.step, step.attempt, step.status])).toEqual([
    ['first', 1, 'interrupted'], ['first', 2, 'succeeded'], ['done', 1, 'succeeded']])
})
