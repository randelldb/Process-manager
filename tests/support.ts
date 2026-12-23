import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import {
  Engine, type Email, type Lookup, type ModelReply, type ModelRequest, type Ports,
} from '@process-manager/engine'
import { emptyCatalog, readFlowFolder, type Catalog, type FlowFiles, type Json } from '@process-manager/flow'
import { FlowStore, migrate, PgRunStore, type Jobs } from '@process-manager/store'

const SERVER = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres'

export interface Database { pool: Pool; url: string; drop(): Promise<void> }

export async function createDatabase(): Promise<Database> {
  const name = `test_${randomUUID().replaceAll('-', '')}`
  const admin = new Pool({ connectionString: SERVER, max: 1 })
  await admin.query(`CREATE DATABASE ${name}`)
  const url = new URL(SERVER)
  url.pathname = `/${name}`
  const pool = new Pool({ connectionString: url.href })
  await migrate(pool)
  return {
    pool,
    url: url.href,
    async drop() {
      await pool.end()
      // The server closes connections a moment later. Dropping too early would break them with an error.
      for (let tries = 0; tries < 40; tries += 1) {
        const { rowCount } = await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname = $1', [name])
        if (rowCount === 0) break
        await new Promise((resolve) => { setTimeout(resolve, 50) })
      }
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`)
      await admin.end()
    },
  }
}

export const catalog: Catalog = {
  ...emptyCatalog,
  actions: new Set(['ledger.book']),
  tools: new Set(['mcp:register/add_note', 'mcp:register/search']),
  secrets: new Set(['CATALOGUE_TOKEN']),
  connections: new Set(['ledger']),
}

export function example(name: string): Promise<FlowFiles> {
  return readFlowFolder(new URL(`../examples/${name}`, import.meta.url).pathname)
}

export function email(fields: Partial<Email> = {}): Email {
  return {
    message_id: `<${randomUUID()}@example.com>`, from: 'sam@example.com', to: ['inbox@example.com'],
    subject: 'Question', text: 'Hello', received_at: '2026-01-01T09:00:00Z', ...fields,
  }
}

type Respond = (request: ModelRequest) => ({ calls: { name: string; input: Json }[] } | { output: unknown })

/** A made-up outside world. It remembers every action, so tests can see whether one was repeated. */
export class World {
  readonly sent: { key: string; to: string; subject: string; body: string }[] = []
  readonly actions: { key: string; action: string }[] = []
  readonly toolCalls: { key: string; tool: string }[] = []
  readonly requests: ModelRequest[] = []
  respond: Respond = () => { throw new Error('The test has no model') }
  script: (path: string, input: Json) => unknown = () => ({})
  tool: (tool: string, input: Json) => unknown = () => ({})
  /** Called after an email was sent or an action was done, to make the answer get lost. */
  afterAction: () => void = () => {}
  tokensPerReply = 10

  readonly ports: Ports = {
    model: {
      respond: async (request): Promise<ModelReply> => {
        this.requests.push(request)
        const reply = this.respond(request)
        const common = { model: 'fake/model', tokens: this.tokensPerReply }
        return 'calls' in reply
          ? { ...common, type: 'calls', calls: reply.calls.map((call, index) => ({ ...call, id: `${this.requests.length}-${index}` })) }
          : { ...common, type: 'output', output: reply.output }
      },
    },
    scripts: { run: async ({ path, input }) => this.script(path, input) },
    mail: {
      reply: async ({ to, subject, body }, { key }) => {
        this.sent.push({ key, to, subject, body })
        this.afterAction()
        return { messageId: `<${key}@fake>` }
      },
      lookup: async ({ key }): Promise<Lookup<{ messageId: string }>> =>
        this.sent.some((mail) => mail.key === key)
          ? { status: 'done', result: { messageId: `<${key}@fake>` } } : { status: 'not_done' },
    },
    actions: {
      call: async (action, _input, { key }) => {
        this.actions.push({ key, action })
        this.afterAction()
        return { id: 'booking-1' }
      },
    },
    tools: {
      call: async (tool, input, { key }) => {
        this.toolCalls.push({ key, tool })
        return this.tool(tool, input)
      },
    },
  }
}

export const noJobs: Jobs = { async advanceRun() {}, async waitDeadline() {} }

export class Setup {
  readonly world = new World()
  readonly flows: FlowStore
  readonly runs: PgRunStore
  readonly engine: Engine
  readonly pool: Pool

  constructor({ pool }: Database) {
    this.pool = pool
    this.flows = new FlowStore(pool)
    this.runs = new PgRunStore(pool, this.flows, noJobs)
    this.engine = new Engine(this.runs, this.world.ports)
  }

  async publish(files: FlowFiles): Promise<number> {
    const result = await this.flows.publish(files, 'olivia', catalog)
    if (!result.ok) throw new Error(JSON.stringify(result.problems, null, 1))
    return result.version
  }

  async start(flow: string, mail = email()): Promise<string> {
    return (await this.runs.startFromEmail(flow, mail)).runId
  }

  async run(id: string) {
    const { rows } = await this.pool.query('SELECT * FROM run WHERE id = $1', [id])
    return rows[0]
  }

  async steps(id: string) {
    return (await this.pool.query('SELECT * FROM step_run WHERE run_id = $1 ORDER BY id', [id])).rows
  }

  async path(id: string): Promise<string[]> {
    return (await this.steps(id)).filter((step) => step.attempt === 1).map((step) => step.step)
  }

  async openWait(id: string) {
    return (await this.pool.query(`SELECT * FROM wait WHERE run_id = $1 AND state = 'open'`, [id])).rows[0]
  }

  async decide(id: string, choice: string, person = { id: 'ann', groups: ['software-approvers'] }): Promise<void> {
    await this.runs.decide((await this.openWait(id)).id, person, choice)
  }

  /** Makes the deadline pass and handles it. */
  async timeOut(id: string): Promise<void> {
    await this.pool.query(`UPDATE wait SET deadline = now() - interval '1 second' WHERE run_id = $1 AND state = 'open'`, [id])
    await this.runs.expireWait((await this.openWait(id)).id)
  }

  /** Makes a retry delay pass. */
  async skipDelay(id: string): Promise<void> {
    await this.pool.query('UPDATE run SET ready_at = now() WHERE id = $1', [id])
  }
}

/** A small flow for tests. The steps are YAML, and other files can be added. */
export function flow(steps: string, files: FlowFiles = {}, head = 'trigger: { type: email, description: Anything. }'): FlowFiles {
  return {
    'flow.yaml': `key: sample\nname: Sample\n${head}\nstart: first\nsteps:\n${steps}\n  done: { type: end, outcome: done }\n`,
    'templates/hello.md': 'Hello',
    'schemas/any.json': '{}',
    ...files,
  }
}
