import type { PoolClient } from 'pg'
import type { PgBoss } from 'pg-boss'

export const ADVANCE_RUN = 'advance-run'
export const WAIT_DEADLINE = 'wait-deadline'

/**
 * Wakes up the workers. A job is only a signal: the run and wait tables decide what
 * happens, so a job that arrives twice or too late does no harm.
 */
export interface Jobs {
  advanceRun(client: PoolClient | null, runId: string, delaySeconds?: number): Promise<void>
  waitDeadline(client: PoolClient | null, waitId: string, deadline: Date): Promise<void>
}

export function bossJobs(boss: PgBoss): Jobs {
  // With a client, the job is created inside the transaction of that client.
  const inside = (client: PoolClient | null) =>
    client ? { db: { executeSql: (text: string, values?: unknown[]) => client.query(text, values) } } : {}
  return {
    async advanceRun(client, runId, delaySeconds = 0) {
      await boss.send(ADVANCE_RUN, { runId }, { ...inside(client), startAfter: delaySeconds, retryLimit: 0 })
    },
    async waitDeadline(client, waitId, deadline) {
      await boss.send(WAIT_DEADLINE, { waitId }, { ...inside(client), startAfter: deadline, retryLimit: 0 })
    },
  }
}

export async function createQueues(boss: PgBoss): Promise<void> {
  await boss.createQueue(ADVANCE_RUN)
  await boss.createQueue(WAIT_DEADLINE)
}
