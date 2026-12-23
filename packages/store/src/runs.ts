import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  continueAt, decisionOutput, LeaseLost, newRun, normalizeAddress, resumeAfterTimeout, resumeWithAnswer, retryStep,
  type Change, type Claim, type Email, type RunData, type RunState, type RunStore, type ToolCallRecord,
  type ToolCallResult, type Trigger, type WaitFor,
} from '@process-manager/engine'
import { checkSchema, toJson, type Json } from '@process-manager/flow'
import { audit, inTransaction, jsonb } from './db.ts'
import type { FlowStore } from './flows.ts'
import type { Jobs } from './jobs.ts'

export interface StoreOptions {
  /** How long a worker keeps a run without a sign of life. */
  leaseMs?: number
  /** The name of this worker, for operators. */
  worker?: string
}

export interface Person {
  id: string
  groups: string[]
}

export type ReplyResult = 'accepted' | 'not_waiting' | 'wrong_sender' | 'duplicate'
export type EventResult = 'accepted' | 'kept' | 'duplicate' | 'invalid'

export class NotAllowed extends Error {}
export class NotPossible extends Error {}

interface RunRow {
  id: string
  flow_key: string
  version: number
  state: RunState
  fence: string
  data: RunData
}

interface WaitRow {
  id: string
  run_id: string
  kind: WaitFor['kind']
  sender: string | null
  deadline: Date | null
}

/** Keeps runs in PostgreSQL. Every change of a run is one transaction, together with the job that continues it. */
export class PgRunStore implements RunStore {
  readonly leaseMs: number
  readonly #pool: Pool
  readonly #flows: FlowStore
  readonly #jobs: Jobs
  readonly #worker: string

  constructor(pool: Pool, flows: FlowStore, jobs: Jobs, options: StoreOptions = {}) {
    this.#pool = pool
    this.#flows = flows
    this.#jobs = jobs
    this.leaseMs = options.leaseMs ?? 60_000
    this.#worker = options.worker ?? `${process.pid}`
  }

  // Starting runs

  /** Starts a run for an email. The same email never starts a second run. */
  async startFromEmail(flowKey: string, email: Email): Promise<{ runId: string; isNew: boolean }> {
    const flow = await this.#flows.load(flowKey, await this.#flows.currentVersion(flowKey))
    if (flow.definition.trigger.type !== 'email') throw new NotPossible(`The flow "${flowKey}" is not started by email`)
    const clean = cleanEmail(email)
    return inTransaction(this.#pool, async (client) => {
      if (!await storeEmail(client, clean)) {
        const { rows } = await client.query<{ id: string }>('SELECT id FROM run WHERE trigger_message_id = $1', [clean.message_id])
        if (!rows[0]) throw new NotPossible('This email was already used as a reply')
        return { runId: rows[0].id, isNew: false }
      }
      return { runId: await this.#insertRun(client, flowKey, { email: clean }), isNew: true }
    })
  }

  /** Starts a run by hand. */
  async startByHand(flowKey: string, input: Json, person: string): Promise<string> {
    const flow = await this.#flows.load(flowKey, await this.#flows.currentVersion(flowKey))
    const { trigger } = flow.definition
    if (trigger.type !== 'manual') throw new NotPossible(`The flow "${flowKey}" is not started by hand`)
    const clean = toJson(input)
    if (trigger.input_schema) {
      const check = checkSchema(flow.files[trigger.input_schema]!, clean)
      if (!check.ok) throw new NotPossible(`The input is not valid: ${check.message}`)
    }
    return inTransaction(this.#pool, async (client) => {
      const runId = await this.#insertRun(client, flowKey, { input: clean })
      await audit(client, person, 'run.start', runId)
      return runId
    })
  }

  async #insertRun(client: PoolClient, flowKey: string, trigger: Trigger): Promise<string> {
    const { rows } = await client.query<{ current_version: number; now: Date }>(
      'SELECT current_version, now() AS now FROM flow WHERE key = $1', [flowKey])
    const { current_version: version, now } = rows[0]!
    const flow = await this.#flows.load(flowKey, version)
    const data = newRun(flow, { id: randomUUID(), version, startedAt: now.toISOString(), trigger })
    await client.query(
      `INSERT INTO run (id, flow_key, version, state, current_step, data, trigger_message_id)
       VALUES ($1, $2, $3, 'queued', $4, $5, $6)`,
      [data.id, flowKey, version, data.cursor.step, jsonb(data), 'email' in trigger ? trigger.email.message_id : null])
    await this.#jobs.advanceRun(client, data.id)
    return data.id
  }

  // What the engine uses

  async claim(runId: string): Promise<Claim | null> {
    const { rows } = await this.#pool.query<RunRow>(
      `UPDATE run SET state = 'running', lease_owner = $2, lease_until = clock_timestamp() + $3 * interval '1 millisecond',
         fence = fence + 1, updated_at = now()
       WHERE id = $1 AND ((state = 'queued' AND ready_at <= clock_timestamp())
         OR (state = 'running' AND lease_until < clock_timestamp()))
       RETURNING *`, [runId, this.#worker, this.leaseMs])
    const row = rows[0]
    if (!row) return null
    return { runId, fence: Number(row.fence), flow: await this.#flows.load(row.flow_key, row.version), data: row.data }
  }

  async renew(claim: Claim): Promise<void> {
    const { rowCount } = await this.#pool.query(
      `UPDATE run SET lease_until = clock_timestamp() + $3 * interval '1 millisecond' WHERE ${HELD}`,
      [claim.runId, claim.fence, this.leaseMs])
    if (rowCount !== 1) throw new LeaseLost('The lease on this run has ended')
  }

  async begin(claim: Claim, data: RunData, input: Json): Promise<void> {
    await inTransaction(this.#pool, async (client) => {
      await this.#saveData(client, claim, data)
      await client.query(
        `UPDATE step_run SET status = 'interrupted', finished_at = clock_timestamp() WHERE run_id = $1 AND status = 'started'`,
        [claim.runId])
      const { step, visit, attempt } = data.cursor
      await client.query('INSERT INTO step_run (run_id, step, visit, attempt, input) VALUES ($1, $2, $3, $4, $5)',
        [claim.runId, step, visit, attempt, jsonb(input)])
    })
  }

  async beginToolCall(claim: Claim, data: RunData, call: ToolCallRecord): Promise<void> {
    await inTransaction(this.#pool, async (client) => {
      await this.#saveData(client, claim, data)
      await client.query(
        `INSERT INTO tool_call (step_run_id, number, tool, effect, input)
         SELECT id, $2, $3, $4, $5 FROM step_run WHERE run_id = $1 AND status = 'started'`,
        [claim.runId, call.number, call.tool, call.effect, jsonb(call.input)])
    })
  }

  async finishToolCall(claim: Claim, number: number, result: ToolCallResult): Promise<void> {
    await inTransaction(this.#pool, async (client) => {
      await this.#hold(client, claim)
      await client.query(
        `UPDATE tool_call SET status = $3, output = $4, error = $5, finished_at = clock_timestamp()
         WHERE number = $2 AND step_run_id = (SELECT id FROM step_run WHERE run_id = $1 AND status = 'started')`,
        [claim.runId, number, result.status, jsonb(result.output), result.error ?? null])
    })
  }

  async commit(claim: Claim, change: Change): Promise<void> {
    await inTransaction(this.#pool, async (client) => {
      await this.#hold(client, claim)
      await this.#save(client, claim.runId, change)
    })
  }

  /** Locks the run and makes sure that this worker still has it. */
  async #hold(client: PoolClient, claim: Claim): Promise<void> {
    const { rowCount } = await client.query(`SELECT 1 FROM run WHERE ${HELD} FOR UPDATE`, [claim.runId, claim.fence])
    if (rowCount !== 1) throw new LeaseLost('The lease on this run has ended')
  }

  async #saveData(client: PoolClient, claim: Claim, data: RunData): Promise<void> {
    const { rowCount } = await client.query(
      `UPDATE run SET data = $3, current_step = $4, updated_at = now() WHERE ${HELD}`,
      [claim.runId, claim.fence, jsonb(data), data.cursor.step])
    if (rowCount !== 1) throw new LeaseLost('The lease on this run has ended')
  }

  /** Saves a change of a run that is locked by this transaction. */
  async #save(client: PoolClient, runId: string, change: Change): Promise<void> {
    const { data, state, finish, wait } = change
    if (finish) {
      await client.query(
        `UPDATE step_run SET status = $2, output = $3, error = $4, model = coalesce($5, model), tokens = coalesce($6, tokens),
           skills = coalesce($7, skills), finished_at = CASE WHEN $2 = 'waiting' THEN NULL ELSE clock_timestamp() END
         WHERE run_id = $1 AND status IN ('started', 'waiting')`,
        [runId, finish.status, jsonb(finish.output), finish.error ?? null, finish.model ?? null,
          finish.tokens ?? null, jsonb(finish.skills)])
    }
    if (finish?.sentEmail) {
      const { key, messageId, to, subject, body } = finish.sentEmail
      await client.query(
        `INSERT INTO outbound_email (key, run_id, message_id, recipient, subject, body)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (key) DO NOTHING`, [key, runId, messageId, to, subject, body])
    }
    // Only a change by the worker itself keeps the lease. Every other change ends it.
    await client.query(
      `UPDATE run SET data = $2, state = $3, current_step = $4, outcome = $5, attention = $6,
         ready_at = now() + $7 * interval '1 second', updated_at = now(),
         fence = CASE WHEN $3 = 'running' THEN fence ELSE fence + 1 END,
         lease_owner = CASE WHEN $3 = 'running' THEN lease_owner END,
         lease_until = CASE WHEN $3 = 'running' THEN lease_until END
       WHERE id = $1`,
      [runId, jsonb(data), state, data.cursor.step, change.outcome ?? null, change.attention ?? null, change.delaySeconds ?? 0])
    if (state === 'queued') await this.#jobs.advanceRun(client, runId, change.delaySeconds)
    if (wait) await this.#openWait(client, change, wait.for, wait.deadline)
  }

  async #openWait(client: PoolClient, { data }: Change, target: WaitFor, deadline: Date | null): Promise<void> {
    const id = randomUUID()
    await client.query(
      `INSERT INTO wait (id, run_id, step, kind, sender, connection, correlation, deadline)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, data.id, data.cursor.step, target.kind,
        target.kind === 'email_reply' ? target.sender : null,
        target.kind === 'connection_event' ? target.connection : null,
        target.kind === 'connection_event' ? target.correlation : null, deadline])
    if (target.kind === 'approval') {
      await client.query('INSERT INTO approval (wait_id, assignees, show, options) VALUES ($1, $2, $3, $4)',
        [id, target.assignees, jsonb(target.show), target.options])
    }
    if (deadline) await this.#jobs.waitDeadline(client, id, deadline)
    if (target.kind === 'connection_event') {
      await this.#matchEvent(client, target.connection, target.correlation)
    }
  }

  // Answers for a waiting run

  /** Gives a reply to a run, but only when that run is waiting for this sender. */
  async acceptReply(runId: string, email: Email): Promise<ReplyResult> {
    const clean = cleanEmail(email)
    return inTransaction(this.#pool, async (client) => {
      const run = await this.#lockRun(client, runId)
      const wait = await openWait(client, runId)
      if (!run || wait?.kind !== 'email_reply' || isPast(wait.deadline)) return 'not_waiting'
      if (wait.sender !== normalizeAddress(clean.from)) return 'wrong_sender'
      if (!await storeEmail(client, clean)) return 'duplicate'
      await closeWait(client, wait.id, 'answered')
      const flow = await this.#flows.load(run.flow_key, run.version)
      await this.#save(client, runId, resumeWithAnswer(flow, run.data, clean, clean))
      return 'accepted'
    })
  }

  /** Records the decision of a person. The caller has already established who that person is. */
  async decide(approvalId: string, person: Person, choice: string, comment = ''): Promise<void> {
    await inTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{ run_id: string; assignees: string[]; options: string[] }>(
        'SELECT run_id, assignees, options FROM approval JOIN wait ON wait.id = wait_id WHERE wait_id = $1', [approvalId])
      const approval = rows[0]
      if (!approval) throw new NotPossible('This approval does not exist')
      if (![person.id, ...person.groups].some((name) => approval.assignees.includes(name))) {
        throw new NotAllowed(`${person.id} may not decide on this request`)
      }
      if (!approval.options.includes(choice)) throw new NotPossible(`"${choice}" is not one of the options`)
      const run = await this.#lockRun(client, approval.run_id)
      const wait = await openWait(client, approval.run_id)
      if (!run || wait?.id !== approvalId || isPast(wait.deadline)) throw new NotPossible('This approval is no longer open')

      const now = new Date()
      await client.query('UPDATE approval SET choice = $2, decided_by = $3, comment = $4, decided_at = $5 WHERE wait_id = $1',
        [approvalId, choice, person.id, comment, now])
      await audit(client, person.id, 'approval.decide', approval.run_id, { choice, comment })
      await closeWait(client, wait.id, 'answered')
      const flow = await this.#flows.load(run.flow_key, run.version)
      const output = toJson(decisionOutput(choice, person.id, comment, now))
      await this.#save(client, run.id, resumeWithAnswer(flow, run.data, output))
    })
  }

  /**
   * Takes in an event of a connection that has already been proved genuine. An event that
   * arrives before its run waits for it is kept.
   */
  async acceptEvent(event: { connection: string; eventId: string; correlation: string; payload: Json }): Promise<EventResult> {
    return inTransaction(this.#pool, async (client) => {
      const { rowCount } = await client.query(
        `INSERT INTO connection_event (connection, event_id, correlation, payload) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`, [event.connection, event.eventId, event.correlation, jsonb(toJson(event.payload))])
      if (rowCount === 0) return 'duplicate'
      return this.#matchEvent(client, event.connection, event.correlation)
    })
  }

  /** Brings a stored event and an open wait together. The lock stops the two from just missing each other. */
  async #matchEvent(client: PoolClient, connection: string, correlation: string): Promise<EventResult> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([connection, correlation])])
    const { rows: waits } = await client.query<{ id: string; run_id: string }>(
      `SELECT id, run_id FROM wait WHERE state = 'open' AND connection = $1 AND correlation = $2 LIMIT 1`,
      [connection, correlation])
    const { rows: events } = await client.query<{ event_id: string; payload: Json }>(
      `SELECT event_id, payload FROM connection_event WHERE used_by IS NULL AND connection = $1 AND correlation = $2
       ORDER BY received_at LIMIT 1`, [connection, correlation])
    const [wait, event] = [waits[0], events[0]]
    if (!wait || !event) return 'kept'
    const run = await this.#lockRun(client, wait.run_id)
    const current = await openWait(client, wait.run_id)
    if (!run || current?.id !== wait.id || isPast(current.deadline)) return 'kept'

    await client.query('UPDATE connection_event SET used_by = $3 WHERE connection = $1 AND event_id = $2',
      [connection, event.event_id, wait.id])
    const flow = await this.#flows.load(run.flow_key, run.version)
    const step = flow.definition.steps[run.data.cursor.step]!
    const schema = step.type === 'wait' && step.for === 'connection_event' ? flow.files[step.output_schema]! : 'false'
    const check = checkSchema(schema, event.payload)
    await closeWait(client, wait.id, 'answered')
    if (!check.ok) {
      const attention = `The event from ${connection} does not match its schema: ${check.message}`
      await this.#save(client, run.id, { data: run.data, state: 'needs_attention', attention, finish: { status: 'failed', error: attention } })
      return 'invalid'
    }
    await this.#save(client, run.id, resumeWithAnswer(flow, run.data, event.payload))
    return 'accepted'
  }

  /** Continues a run whose deadline has passed. Does nothing when the answer came first. */
  async expireWait(waitId: string): Promise<boolean> {
    return inTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{ run_id: string }>('SELECT run_id FROM wait WHERE id = $1', [waitId])
      const run = rows[0] && await this.#lockRun(client, rows[0].run_id)
      const wait = run && await openWait(client, run.id)
      if (!wait || wait.id !== waitId || !isPast(wait.deadline)) return false
      await closeWait(client, waitId, 'timed_out')
      const flow = await this.#flows.load(run.flow_key, run.version)
      await this.#save(client, run.id, resumeAfterTimeout(flow, run.data))
      return true
    })
  }

  // What an operator can do

  async retry(runId: string, person: string): Promise<void> {
    await this.#operate(runId, person, 'run.retry', {}, ['needs_attention'],
      async (run) => retryStep(await this.#flows.load(run.flow_key, run.version), run.data))
  }

  async continueAt(runId: string, person: string, step: string, reason: string): Promise<void> {
    if (!reason.trim()) throw new NotPossible('Continuing at another step needs a reason')
    await this.#operate(runId, person, 'run.continue', { step, reason }, ['needs_attention'],
      async (run) => continueAt(await this.#flows.load(run.flow_key, run.version), run.data, step))
  }

  async cancel(runId: string, person: string, reason = ''): Promise<void> {
    await this.#operate(runId, person, 'run.cancel', { reason }, ['queued', 'running', 'waiting', 'needs_attention'],
      async (run) => ({ data: run.data, state: 'cancelled' }))
  }

  async #operate(
    runId: string, person: string, action: string, details: object, from: RunState[],
    change: (run: RunRow) => Promise<Change>,
  ): Promise<void> {
    await inTransaction(this.#pool, async (client) => {
      const run = await this.#lockRun(client, runId)
      if (!run) throw new NotPossible('This run does not exist')
      if (!from.includes(run.state)) throw new NotPossible(`This is not possible for a run that is ${run.state}`)
      const next = await change(run)
      if (next.state === 'cancelled') {
        await client.query(`UPDATE wait SET state = 'cancelled', closed_at = now() WHERE run_id = $1 AND state = 'open'`, [runId])
        await client.query(
          `UPDATE step_run SET status = 'cancelled', finished_at = clock_timestamp()
           WHERE run_id = $1 AND status IN ('started', 'waiting')`, [runId])
      }
      await audit(client, person, action, runId, { ...details, at: run.data.cursor.step })
      await this.#save(client, runId, next)
    })
  }

  /** Wakes up everything that should be moving but is not, for example after a crash. */
  async sweep(): Promise<void> {
    const { rows: runs } = await this.#pool.query<{ id: string }>(
      `SELECT id FROM run WHERE (state = 'queued' AND ready_at < now() - interval '10 seconds')
         OR (state = 'running' AND lease_until < now())`)
    for (const { id } of runs) await this.#jobs.advanceRun(null, id)
    const { rows: waits } = await this.#pool.query<{ id: string }>(
      `SELECT id FROM wait WHERE state = 'open' AND deadline < now() - interval '10 seconds'`)
    for (const { id } of waits) await this.expireWait(id)
  }

  async #lockRun(client: PoolClient, runId: string): Promise<RunRow | undefined> {
    return (await client.query<RunRow>('SELECT * FROM run WHERE id = $1 FOR UPDATE', [runId])).rows[0]
  }
}

const HELD = `id = $1 AND fence = $2 AND state = 'running' AND lease_until > clock_timestamp()`

function isPast(deadline: Date | null): boolean {
  return deadline !== null && deadline.getTime() <= Date.now()
}

async function openWait(client: PoolClient, runId: string): Promise<WaitRow | undefined> {
  return (await client.query<WaitRow>(`SELECT * FROM wait WHERE run_id = $1 AND state = 'open'`, [runId])).rows[0]
}

async function closeWait(client: PoolClient, waitId: string, state: 'answered' | 'timed_out'): Promise<void> {
  await client.query('UPDATE wait SET state = $2, closed_at = now() WHERE id = $1', [waitId, state])
}

function cleanEmail(email: Email): Email {
  return { ...(toJson(email) as Email), from: normalizeAddress(email.from) }
}

/** Returns false when this email was stored before. */
async function storeEmail(client: PoolClient, email: Email): Promise<boolean> {
  const { rowCount } = await client.query(
    'INSERT INTO email (message_id, sender, content) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [email.message_id, email.from, jsonb(email)])
  return rowCount === 1
}
