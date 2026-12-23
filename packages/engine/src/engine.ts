import {
  checkSchema, EMAIL_REPLY, renderTemplate, toJson,
  type AgentStep, type Flow, type Json, type JsonObject, type Step, type StepOf,
} from '@process-manager/flow'
import { messageOf, runAgent, untilAborted, withTimeout } from './agent.ts'
import { isTrue } from './condition.ts'
import { NotPerformed, type CallContext, type Lookup, type Ports } from './ports.ts'
import { LeaseLost, type Claim, type RunStore } from './run-store.ts'
import {
  deadlineAfter, moveTo, normalizeAddress, resolveInput, scopeOf, stepKey,
  type Change, type Email, type RunData, type RunState, type StepFinish, type WaitFor,
} from './run.ts'

/** How often a step may be repeated before a person must look at it. */
const MAX_REPEATS = 3

export interface EngineOptions {
  now?: () => Date
}

/** What one attempt of a step leads to. */
type Result = { finish?: Omit<StepFinish, 'status'>; tokens?: number } & (
  | { type: 'next'; to: string; output?: Json }
  | { type: 'wait'; for: WaitFor; deadline: Date | null }
  | { type: 'end'; outcome: string }
  | { type: 'handoff'; reason: string }
  | { type: 'failed'; error: string; repeatable: boolean }
)

export class Engine {
  readonly #store: RunStore
  readonly #ports: Ports
  readonly #now: () => Date

  constructor(store: RunStore, ports: Ports, options: EngineOptions = {}) {
    this.#store = store
    this.#ports = ports
    this.#now = options.now ?? (() => new Date())
  }

  /** Runs a run until it waits, stops or ends. Returns null when this worker does not have the run. */
  async advance(runId: string): Promise<RunState | null> {
    const claim = await this.#store.claim(runId)
    if (!claim) return null
    const lease = this.#keepLease(claim)
    try {
      let data = claim.data
      while (true) {
        const change = await this.#runStep(claim, data, lease.signal)
        await this.#store.commit(claim, change)
        if (change.state !== 'running') return change.state
        data = change.data
      }
    } catch (error) {
      if (error instanceof LeaseLost || lease.signal.aborted) return null
      throw error
    } finally {
      lease.stop()
    }
  }

  #keepLease(claim: Claim): { signal: AbortSignal; stop: () => void } {
    const lost = new AbortController()
    let renewedAt = Date.now()
    const timer = setInterval(() => {
      const startedAt = Date.now()
      this.#store.renew(claim).then(
        () => { renewedAt = startedAt },
        (error: unknown) => {
          // A short database fault is harmless as long as the lease itself has not ended.
          if (error instanceof LeaseLost || Date.now() - renewedAt > this.#store.leaseMs * 0.8) {
            lost.abort(new LeaseLost('The lease on this run has ended'))
          }
        },
      )
    }, this.#store.leaseMs / 4)
    return { signal: lost.signal, stop: () => clearInterval(timer) }
  }

  async #runStep(claim: Claim, before: RunData, lease: AbortSignal): Promise<Change> {
    const { flow } = claim
    const data = structuredClone(before)
    const { cursor } = data
    const step = flow.definition.steps[cursor.step]!

    const interrupted = cursor.started
    if (interrupted) {
      const problem = this.#whyNotRepeat(step, data)
      if (problem) return stopForPerson(data, problem, { status: 'failed', error: problem })
      cursor.repeats += 1
    } else if (cursor.attempt === 0) {
      if (data.used.visits >= flow.definition.limits.max_step_visits) {
        return stopForPerson(data, 'This run has visited more steps than its flow allows')
      }
      data.used.visits += 1
      data.visits[cursor.step] = cursor.visit
      delete data.outputs[cursor.step]
    }
    const approved = cursor.retryApproved
    cursor.retryApproved = false
    cursor.started = true
    cursor.attempt += 1

    let input: JsonObject
    try {
      input = this.#prepareInput(flow, step, data)
    } catch (error) {
      await this.#store.begin(claim, data, null)
      return stopForPerson(data, messageOf(error), { status: 'failed', error: messageOf(error) })
    }
    await this.#store.begin(claim, data, input)

    const result = await this.#perform(claim, step, input, data, lease, approved)
    lease.throwIfAborted()
    return this.#toChange(data, result)
  }

  /** Decides whether a step that was interrupted by a restart may run again. */
  #whyNotRepeat(step: Step, { cursor }: RunData): string | null {
    if (cursor.repeats >= MAX_REPEATS) return 'This step was interrupted too often'
    if (step.type === 'agent' && cursor.wrote) {
      return 'The model step was interrupted after it had made a change in another system'
    }
    if (step.type === 'script' && !step.retry_safe) {
      return 'The script was interrupted, and it is not certain what it did'
    }
    return null
  }

  #prepareInput(flow: Flow, step: Step, data: RunData): JsonObject {
    if (step.type === 'approval') return resolveInput(data, step.show)
    if (step.type === 'wait' && step.for === 'connection_event') {
      const { correlation } = resolveInput(data, { correlation: step.correlation })
      if (typeof correlation !== 'string' && typeof correlation !== 'number') {
        throw new Error(`"${step.correlation}" has no value to recognise the event by`)
      }
      return { correlation: String(correlation) }
    }
    if (!('input' in step)) return {}
    const input = resolveInput(data, step.input)
    if (step.type !== 'action' || step.action !== EMAIL_REPLY) return input

    // The address and the subject come from the original email, never from a step.
    const { email } = triggerEmail(data)
    const { template, ...values } = input
    return {
      to: email.from,
      subject: /^re:/i.test(email.subject) ? oneLine(email.subject) : `Re: ${oneLine(email.subject)}`,
      body: renderTemplate(flow.files[template as string]!, values),
      in_reply_to: (data.replies.at(-1) ?? email).message_id,
    }
  }

  async #perform(
    claim: Claim, step: Step, input: JsonObject, data: RunData, lease: AbortSignal, approved: boolean,
  ): Promise<Result> {
    const { cursor } = data
    const context: CallContext = { step: cursor.step, visit: cursor.visit, key: stepKey(data), signal: lease }
    switch (step.type) {
      case 'agent':
        return this.#performAgent(claim, step, input, data, context)
      case 'script':
        return this.#performScript(claim.flow, step, input, context)
      case 'action':
        return this.#performAction(claim.flow, step, input, context, cursor.attempt > 1, approved)
      case 'branch':
        try {
          const scope = scopeOf(data)
          return { type: 'next', to: step.when.find((option) => isTrue(option.if, scope))?.next ?? step.else }
        } catch (error) {
          return { type: 'failed', error: messageOf(error), repeatable: false }
        }
      case 'approval':
        return {
          type: 'wait',
          for: { kind: 'approval', assignees: step.assignees, show: input, options: step.options },
          deadline: step.timeout ? deadlineAfter(this.#now(), step.timeout) : null,
        }
      case 'wait':
        return {
          type: 'wait',
          for: step.for === 'email_reply'
            ? { kind: 'email_reply', sender: normalizeAddress(triggerEmail(data).email.from) }
            : { kind: 'connection_event', connection: step.connection, correlation: input.correlation as string },
          deadline: deadlineAfter(this.#now(), step.timeout),
        }
      case 'handoff':
        return { type: 'handoff', reason: step.reason }
      case 'end':
        return { type: 'end', outcome: step.outcome }
    }
  }

  async #performAgent(
    claim: Claim, step: AgentStep, input: JsonObject, data: RunData, context: CallContext,
  ): Promise<Result> {
    const result = await runAgent({
      flow: claim.flow,
      step,
      input,
      ports: this.#ports,
      context,
      tokensLeft: claim.flow.definition.limits.max_model_tokens - data.used.tokens,
      onToolCall: async (call) => {
        if (call.effect === 'write') data.cursor.wrote = true
        await this.#store.beginToolCall(claim, data, call)
      },
      onToolResult: (number, outcome) => this.#store.finishToolCall(claim, number, outcome),
    })
    const { model, tokens, skills } = result
    const common = { tokens, finish: { model, tokens, skills } }
    if (result.type === 'output') return { ...common, type: 'next', to: step.next, output: result.output }
    if (result.type === 'no_skill') {
      return {
        ...common, type: 'next', to: step.on_no_skill!,
        finish: { ...common.finish, error: `No skill fits: ${result.reason}` },
      }
    }
    return { ...common, type: 'failed', error: result.error, repeatable: result.repeatable }
  }

  async #performScript(
    flow: Flow, step: StepOf<'script'>, input: JsonObject, context: CallContext,
  ): Promise<Result> {
    const call = withTimeout(context, step.timeout)
    try {
      const output = await untilAborted(call.signal, this.#ports.scripts.run({
        path: step.run, files: flow.files, input, secrets: step.secrets, network: step.network,
      }, call))
      return checkedOutput(flow, step, output)
    } catch (error) {
      context.signal.throwIfAborted()
      return { type: 'failed', error: messageOf(error), repeatable: step.retry_safe }
    }
  }

  async #performAction(
    flow: Flow, step: StepOf<'action'>, input: JsonObject, context: CallContext, repeated: boolean, approved: boolean,
  ): Promise<Result> {
    const { mail, actions } = this.#ports
    const isEmail = step.action === EMAIL_REPLY
    const succeed = (result: unknown): Result => {
      if (!isEmail) return checkedOutput(flow, step, result)
      const { messageId } = result as { messageId: string }
      const { to, subject, body } = input as { to: string; subject: string; body: string }
      return {
        ...checkedOutput(flow, step, { message_id: messageId }),
        finish: { sentEmail: { key: context.key, to, subject, body, messageId } },
      }
    }
    const lookup = async (): Promise<Lookup<unknown>> => {
      const call = withTimeout(context, step.timeout)
      try {
        const search = isEmail ? mail.lookup?.(call) : actions.lookup?.(step.action, call)
        return search ? await untilAborted<Lookup<unknown>>(call.signal, search) : { status: 'unknown' }
      } catch {
        context.signal.throwIfAborted()
        return { status: 'unknown' }
      }
    }

    if (repeated) {
      const earlier = await lookup()
      if (earlier.status === 'done') return succeed(earlier.result)
      if (earlier.status === 'unknown' && !step.retry_safe && !approved) {
        return { type: 'failed', error: UNCERTAIN, repeatable: false }
      }
    }
    const call = withTimeout(context, step.timeout)
    try {
      return succeed(await untilAborted<unknown>(call.signal, isEmail
        ? mail.reply({
          to: input.to as string, subject: input.subject as string,
          body: input.body as string, inReplyTo: input.in_reply_to as string,
        }, call)
        : actions.call(step.action, input, call)))
    } catch (error) {
      context.signal.throwIfAborted()
      if (error instanceof NotPerformed) {
        return { type: 'failed', error: error.message, repeatable: step.retry_safe }
      }
      const afterwards = await lookup()
      if (afterwards.status === 'done') return succeed(afterwards.result)
      return { type: 'failed', error: `${UNCERTAIN}: ${messageOf(error)}`, repeatable: step.retry_safe }
    }
  }

  #toChange(data: RunData, result: Result): Change {
    const { cursor } = data
    data.used.tokens += result.tokens ?? 0
    const finish = (status: StepFinish['status'], more: Partial<StepFinish> = {}): StepFinish =>
      ({ ...result.finish, ...more, status })
    switch (result.type) {
      case 'next':
        if (result.output !== undefined) data.outputs[cursor.step] = result.output
        return { data: moveTo(data, result.to), state: 'running', finish: finish('succeeded', { output: result.output }) }
      case 'wait':
        cursor.started = false
        return { data, state: 'waiting', wait: { for: result.for, deadline: result.deadline }, finish: finish('waiting') }
      case 'end':
        cursor.started = false
        return { data, state: 'completed', outcome: result.outcome, finish: finish('succeeded') }
      case 'handoff':
        return stopForPerson(data, result.reason, finish('succeeded'))
      case 'failed':
        if (!result.repeatable || cursor.repeats >= MAX_REPEATS) {
          return stopForPerson(data, result.error, finish('failed', { error: result.error }))
        }
        cursor.repeats += 1
        cursor.started = false
        return {
          data, state: 'queued', delaySeconds: 2 ** cursor.repeats,
          finish: finish('failed', { error: result.error }),
        }
    }
  }
}

const UNCERTAIN = 'It is not certain whether this action happened'

function stopForPerson(data: RunData, attention: string, finish?: StepFinish): Change {
  data.cursor.started = false
  return { data, state: 'needs_attention', attention, finish }
}

function checkedOutput(
  flow: Flow, step: StepOf<'script'> | StepOf<'action'>, value: unknown,
): Result {
  const output = toJson(value)
  if (step.output_schema) {
    const check = checkSchema(flow.files[step.output_schema]!, output)
    if (!check.ok) {
      return { type: 'failed', error: `The result does not match ${step.output_schema}: ${check.message}`, repeatable: false }
    }
  }
  return { type: 'next', to: step.next, output }
}

function triggerEmail(data: RunData): { email: Email } {
  if (!('email' in data.trigger)) throw new Error('This run was not started by an email')
  return data.trigger
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim()
}
