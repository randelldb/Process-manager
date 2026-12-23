import { isDeepStrictEqual } from 'node:util'
import {
  checkSchema, validateFlow, type Catalog, type Flow, type FlowFiles, type FlowTest, type Json, type Problem, type Validation,
} from '@process-manager/flow'
import { NO_SKILL_FITS, OPEN_SKILL } from './agent.ts'
import { Engine } from './engine.ts'
import { NotPerformed, type CallContext, type ModelReply, type Ports } from './ports.ts'
import type { Claim, RunStore } from './run-store.ts'
import { newRun, resumeAfterTimeout, resumeWithAnswer, type Change, type RunData, type Trigger } from './run.ts'

/** Everything that must hold before a flow can be published: it is valid, and its own tests pass. */
export async function checkFlow(files: FlowFiles, catalog: Catalog): Promise<Validation> {
  const validation = validateFlow(files, catalog)
  if (!validation.ok) return validation
  const problems: Problem[] = []
  for (const test of validation.flow.tests) {
    const problem = await runFlowTest(validation.flow, test)
    if (problem) problems.push({ at: `test "${test.name}"`, message: problem })
  }
  return problems.length > 0 ? { ok: false, problems } : validation
}

const START = new Date('2026-01-01T09:00:00Z')

/** Runs one test of a flow in memory. No action is carried out. Returns what went wrong, or null. */
export async function runFlowTest(flow: Flow, test: FlowTest): Promise<string | null> {
  const trigger = triggerFor(flow, test)
  if (typeof trigger === 'string') return trigger
  const store = new OneRunStore(flow, newRun(flow, { id: 'test', version: 1, startedAt: START.toISOString(), trigger }))
  const engine = new Engine(store, stubPorts(test), { now: () => START })
  const events = [...test.events]

  while (true) {
    const state = await engine.advance('test')
    if (state === 'queued') continue
    if (state !== 'waiting') break
    const event = events.shift()
    const at = store.data.cursor.step
    if (!event) return `The run waits at "${at}", but the test has no event left`
    const change = applyEvent(flow, store, event)
    if (typeof change === 'string') return `At "${at}": ${change}`
    store.save(change)
  }

  const { change, path } = store
  if (events.length > 0) return `The run stopped at "${path.at(-1)}" with ${events.length} unused event(s)`
  if (!isDeepStrictEqual(path, test.expect.path)) {
    return `Expected the path ${test.expect.path.join(' > ')}, but it was ${path.join(' > ')}${
      change.attention ? ` (${change.attention})` : ''}`
  }
  const expected = 'outcome' in test.expect ? `outcome ${test.expect.outcome}` : 'attention of a person'
  const actual = change.state === 'completed' ? `outcome ${change.outcome}` : 'attention of a person'
  return expected === actual ? null : `Expected ${expected}, but it was ${actual}: ${change.attention ?? ''}`
}

function triggerFor(flow: Flow, test: FlowTest): Trigger | string {
  if (flow.definition.trigger.type === 'manual') {
    return test.input === undefined ? 'The test needs an input, because the flow is started by hand' : { input: test.input }
  }
  if (!test.email) return 'The test needs an email, because an email starts the flow'
  return {
    email: { ...test.email, message_id: '<test@example.com>', to: ['inbox@example.com'], received_at: START.toISOString() },
  }
}

function applyEvent(flow: Flow, store: OneRunStore, event: FlowTest['events'][number]): Change | string {
  const { data } = store
  const waiting = store.change.wait!
  if ('timeout' in event) {
    return waiting.deadline ? resumeAfterTimeout(flow, data) : 'this step has no timeout'
  }
  const { kind } = waiting.for
  if ('reply' in event) {
    if (kind !== 'email_reply' || !('email' in data.trigger)) return 'the step does not wait for a reply'
    const reply = { ...data.trigger.email, text: event.reply, message_id: `<reply-${data.replies.length + 1}@example.com>` }
    return resumeWithAnswer(flow, data, reply, reply)
  }
  if ('decide' in event) {
    if (kind !== 'approval') return 'the step does not wait for a decision'
    if (!waiting.for.options.includes(event.decide)) return `"${event.decide}" is not an option`
    return resumeWithAnswer(flow, data, decisionOutput(event.decide, 'test', '', START))
  }
  const step = flow.definition.steps[data.cursor.step]!
  if (step.type !== 'wait' || step.for !== 'connection_event') return 'the step does not wait for an event'
  const check = checkSchema(flow.files[step.output_schema]!, event.event)
  return check.ok ? resumeWithAnswer(flow, data, event.event) : `the event does not match its schema: ${check.message}`
}

/** The output of an approval step. */
export function decisionOutput(choice: string, by: string, comment: string, at: Date): Json {
  return { choice, decided_by: by, comment, decided_at: at.toISOString() }
}

function stubPorts(test: FlowTest): Ports {
  const answer = <T>(answers: Record<string, T[]>, { step, visit }: CallContext): T => {
    const found = Object.hasOwn(answers, step) ? answers[step]![visit - 1] : undefined
    if (found === undefined) throw new NotPerformed(`The test has no answer for visit ${visit} of "${step}"`)
    return found
  }
  return {
    model: {
      async respond(request, context): Promise<ModelReply> {
        const stub = answer(test.model, context)
        const reply = { model: 'test/stub', tokens: 0 }
        if ('no_skill' in stub) {
          return { ...reply, type: 'calls', calls: [{ id: '1', name: NO_SKILL_FITS, input: { reason: stub.no_skill } }] }
        }
        if (stub.open_skills.length > 0 && request.transcript.length === 0) {
          return {
            ...reply, type: 'calls',
            calls: stub.open_skills.map((name, index) => ({ id: String(index), name: OPEN_SKILL, input: { name } })),
          }
        }
        return { ...reply, type: 'output', output: stub.output }
      },
    },
    scripts: { run: async (_call, context) => answer(test.scripts, context) },
    mail: { reply: async (_mail, { key }) => ({ messageId: `<${key}@example.com>` }) },
    actions: { call: async (_action, _input, context) => answer(test.actions, context) },
    tools: { call: async (tool) => { throw new NotPerformed(`A flow test does not call ${tool}`) } },
  }
}

/** Keeps a single run in memory. */
class OneRunStore implements RunStore {
  readonly leaseMs = 60_000
  readonly path: string[] = []
  readonly flow: Flow
  data: RunData
  change!: Change

  constructor(flow: Flow, data: RunData) {
    this.flow = flow
    this.data = data
  }

  save(change: Change): void {
    this.data = change.data
    this.change = change
  }

  async claim(runId: string): Promise<Claim> {
    return { runId, fence: 1, flow: this.flow, data: this.data }
  }

  async begin(_claim: Claim, data: RunData): Promise<void> {
    if (data.cursor.attempt === 1) this.path.push(data.cursor.step)
  }

  async commit(_claim: Claim, change: Change): Promise<void> {
    this.save(change)
  }

  async renew(): Promise<void> {}
  async beginToolCall(): Promise<void> {}
  async finishToolCall(): Promise<void> {}
}
