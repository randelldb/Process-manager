import { hostname } from 'node:os'
import type { Pool } from 'pg'
import { PgBoss } from 'pg-boss'
import { Engine, type Ports } from '@process-manager/engine'
import { ADVANCE_RUN, bossJobs, createQueues, FlowStore, migrate, PgRunStore, WAIT_DEADLINE } from '@process-manager/store'

export interface Worker {
  flows: FlowStore
  runs: PgRunStore
  /** Finishes the steps in progress and stops. */
  stop(): Promise<void>
}

export interface WorkerOptions {
  leaseMs?: number
  /** How many runs this worker handles at the same time. */
  concurrency?: number
  sweepSeconds?: number
}

export async function startWorker(pool: Pool, ports: Ports, options: WorkerOptions = {}): Promise<Worker> {
  const log = (error: unknown) => console.error(new Date().toISOString(), error)
  // Without a listener, a lost idle connection would end the process.
  pool.on('error', log)
  await migrate(pool)
  const boss = new PgBoss({ db: { executeSql: (text, values) => pool.query(text, values) } })
  boss.on('error', log)
  await boss.start()
  await createQueues(boss)

  const flows = new FlowStore(pool)
  const runs = new PgRunStore(pool, flows, bossJobs(boss), {
    leaseMs: options.leaseMs, worker: `${hostname()}/${process.pid}`,
  })
  const engine = new Engine(runs, ports)
  await boss.work<{ runId: string }>(ADVANCE_RUN,
    { localConcurrency: options.concurrency ?? 5, pollingIntervalSeconds: 0.5 },
    async ([job]) => {
      if (!job) return
      // After an unexpected error the lease ends, and the sweeper offers the run again.
      await engine.advance(job.data.runId).catch(log)
    })
  await boss.work<{ waitId: string }>(WAIT_DEADLINE, { pollingIntervalSeconds: 1 },
    async ([job]) => { if (job) await runs.expireWait(job.data.waitId) })

  await runs.sweep()
  const sweeper = setInterval(() => { runs.sweep().catch(log) }, (options.sweepSeconds ?? 15) * 1000)
  return {
    flows,
    runs,
    async stop() {
      clearInterval(sweeper)
      await boss.stop({ graceful: true })
      pool.off('error', log)
    },
  }
}
