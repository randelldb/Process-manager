import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import type { Email, Ports } from '@process-manager/engine'
import { emptyCatalog, readFlowFolder } from '@process-manager/flow'
import { startWorker, type Worker } from '@process-manager/worker'

/**
 * Shows the engine at work with both example flows. The mailbox, the model and the
 * scripts are fakes with fixed answers. The database, the worker and the engine are real.
 */

const FOLDER = new URL('../examples/', import.meta.url).pathname
const pool = new Pool({
  connectionString: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres', max: 20,
})

const ports: Ports = {
  model: {
    async respond({ input, tools, transcript }) {
      const common = { model: 'fake/model', tokens: 100 }
      const { email, replies = [] } = input as unknown as { email: Email; replies?: Email[] }
      if (tools.some((tool) => tool.name === 'open_skill')) {
        if (!/licen|drawboard/i.test(email.text)) {
          return { ...common, type: 'calls', calls: [{ id: '1', name: 'no_skill_fits', input: { reason: 'Not about software' } }] }
        }
        if (transcript.length === 0) {
          return { ...common, type: 'calls', calls: [{ id: '1', name: 'open_skill', input: { name: 'extra-licences' } }] }
        }
        return { ...common, type: 'output', output: { text: 'We noted your request for 2 extra Drawboard licences.' } }
      }
      const purpose = [email, ...replies].some((mail) => /drawing/i.test(mail.text)) ? 'Drawing' : null
      return {
        ...common, type: 'output',
        output: { software_name: 'Drawboard', supplier: null, purpose, number_of_users: 3, missing: purpose ? [] : ['purpose'] },
      }
    },
  },
  scripts: { run: async () => ({ status: 'unknown' }) },
  mail: {
    async reply({ to, subject, body }, { key }) {
      console.log(`      email to ${to} | ${subject} | ${body.trim().split('\n')[0]}`)
      return { messageId: `<${key}@example.com>` }
    },
  },
  actions: { call: async () => null },
  tools: { call: async () => null },
}

const email = (text: string): Email => ({
  message_id: `<${randomUUID()}@example.com>`, from: 'sam@example.com', to: ['software@example.com'],
  subject: 'Drawboard', text, received_at: new Date().toISOString(),
})

/** Waits until the run stops moving, and prints the steps that were not printed yet. */
async function follow(runId: string, seen: Set<string>): Promise<void> {
  while (true) {
    const { rows: [run] } = await pool.query('SELECT state, outcome, attention FROM run WHERE id = $1', [runId])
    if (!['queued', 'running'].includes(run.state)) {
      const { rows } = await pool.query('SELECT id, step, status, skills FROM step_run WHERE run_id = $1 ORDER BY id', [runId])
      for (const step of rows) {
        if (seen.has(step.id)) continue
        seen.add(step.id)
        console.log(`   ${step.step} (${step.status})${step.skills?.length ? ` with skill ${step.skills.join(', ')}` : ''}`)
      }
      console.log(`   => ${run.state}${run.outcome ? `: ${run.outcome}` : ''}${run.attention ? `: ${run.attention}` : ''}\n`)
      return
    }
    await new Promise((resolve) => { setTimeout(resolve, 100) })
  }
}

async function show(worker: Worker): Promise<void> {
  for (const name of ['software-approval-box', 'software-approval']) {
    const result = await worker.flows.publish(await readFlowFolder(FOLDER + name), 'demo', {
      ...emptyCatalog, secrets: new Set(['CATALOGUE_TOKEN']),
    })
    if (!result.ok) throw new Error(JSON.stringify(result.problems))
    console.log(`Published ${name}, version ${result.version}`)
  }

  const start = async (title: string, flow: string, text: string) => {
    console.log(`\n${title}\n   email from sam@example.com: "${text}"`)
    const { runId } = await worker.runs.startFromEmail(flow, email(text))
    const seen = new Set<string>()
    await follow(runId, seen)
    return { runId, seen }
  }
  await start('1. The model picks a skill from the box', 'software-approval-box', 'Can we have 2 extra Drawboard licences?')
  await start('2. No skill fits, so a person gets it', 'software-approval-box', 'Can I have a new chair?')

  const { runId, seen } = await start('3. A fixed flow asks for what is missing', 'software-approval', 'May the three of us use Drawboard?')
  console.log('   reply from sam@example.com: "We use it for drawing."')
  await worker.runs.acceptReply(runId, email('We use it for drawing.'))
  await follow(runId, seen)

  console.log('   ann decides: approved')
  const { rows: [wait] } = await pool.query(`SELECT id FROM wait WHERE run_id = $1 AND state = 'open'`, [runId])
  await worker.runs.decide(wait.id, { id: 'ann', groups: ['software-approvers'] }, 'approved')
  await follow(runId, seen)
}

const worker = await startWorker(pool, ports)
try {
  await show(worker)
} finally {
  await worker.stop()
  await pool.end()
}
