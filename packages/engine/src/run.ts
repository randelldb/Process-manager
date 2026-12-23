import {
  exitsOf, parseDuration, resolveValue, toJson,
  type Flow, type Json, type JsonObject, type Scope,
} from '@process-manager/flow'

/** An email as a flow sees it, through $.trigger.email and $.replies. */
export type Email = {
  message_id: string
  from: string
  to: string[]
  subject: string
  text: string
  received_at: string
}

export type Trigger = { email: Email } | { input: Json }

export type RunState = 'queued' | 'running' | 'waiting' | 'needs_attention' | 'completed' | 'cancelled'

/** Where a run is. An attempt of 0 means that this visit to the step has not begun. */
export interface Cursor {
  step: string
  visit: number
  attempt: number
  /** An attempt began and its result is not known. After a restart this means it was interrupted. */
  started: boolean
  /** A write tool was called during this visit. */
  wrote: boolean
  /** How often this visit was repeated without a person asking for it. */
  repeats: number
  /** An operator asked for the next attempt, and so accepts that it may repeat an action. */
  retryApproved: boolean
}

/** Everything a run remembers. It starts empty and is saved together with every step. */
export interface RunData {
  id: string
  flow: string
  version: number
  startedAt: string
  trigger: Trigger
  replies: Email[]
  outputs: JsonObject
  visits: Record<string, number>
  /** Used since the start, or since an operator last continued the run. */
  used: { visits: number; tokens: number }
  cursor: Cursor
}

export type WaitFor =
  | { kind: 'email_reply'; sender: string }
  | { kind: 'connection_event'; connection: string; correlation: string }
  | { kind: 'approval'; assignees: string[]; show: Json; options: string[] }

/** What the engine asks the store to save, in one transaction. */
export interface Change {
  data: RunData
  state: RunState
  outcome?: string
  /** Why a person must look at this run. */
  attention?: string
  /** For a queued run: how long to wait before the next attempt. */
  delaySeconds?: number
  wait?: { for: WaitFor; deadline: Date | null }
  /** The result of the step attempt that began earlier, if one did. */
  finish?: StepFinish
}

export interface StepFinish {
  status: 'succeeded' | 'waiting' | 'failed'
  output?: Json
  error?: string
  model?: string
  tokens?: number
  skills?: string[]
  sentEmail?: SentEmail
}

export interface SentEmail {
  key: string
  to: string
  subject: string
  body: string
  messageId: string
}

export function newRun(flow: Flow, run: Pick<RunData, 'id' | 'version' | 'startedAt' | 'trigger'>): RunData {
  return {
    ...run,
    trigger: toJson(run.trigger) as Trigger,
    flow: flow.definition.key,
    replies: [],
    outputs: {},
    visits: {},
    used: { visits: 0, tokens: 0 },
    cursor: cursorAt(flow.definition.start, 1),
  }
}

function cursorAt(step: string, visit: number): Cursor {
  return { step, visit, attempt: 0, started: false, wrote: false, repeats: 0, retryApproved: false }
}

/** Moves to another step. */
export function moveTo(data: RunData, step: string): RunData {
  return { ...data, cursor: cursorAt(step, (data.visits[step] ?? 0) + 1) }
}

export function scopeOf(data: RunData): Scope {
  return {
    trigger: data.trigger as JsonObject,
    run: { id: data.id, flow: data.flow, version: data.version, started_at: data.startedAt },
    replies: data.replies as Json[],
    outputs: data.outputs,
    visits: data.visits,
  }
}

export function resolveInput(data: RunData, input: Record<string, Json>): JsonObject {
  return resolveValue(input, scopeOf(data)) as JsonObject
}

/** The same for every attempt of one visit, so that a receiving system can recognise a repeat. */
export function stepKey({ id, cursor }: RunData): string {
  return `${id}/${cursor.step}/${cursor.visit}`
}

export function normalizeAddress(address: string): string {
  return address.trim().toLowerCase()
}

export function deadlineAfter(now: Date, duration: string): Date {
  return new Date(now.getTime() + parseDuration(duration)!)
}

/** Continues a waiting run with the answer it was waiting for. */
export function resumeWithAnswer(flow: Flow, data: RunData, output: Json, reply?: Email): Change {
  const step = flow.definition.steps[data.cursor.step]!
  if (!('next' in step)) throw new Error(`Step "${data.cursor.step}" cannot receive an answer`)
  const next = moveTo({
    ...data,
    outputs: { ...data.outputs, [data.cursor.step]: output },
    replies: reply ? [...data.replies, reply] : data.replies,
  }, step.next)
  return { data: next, state: 'queued', finish: { status: 'succeeded', output } }
}

/** Continues a waiting run whose deadline has passed. */
export function resumeAfterTimeout(flow: Flow, data: RunData): Change {
  const exit = exitsOf(flow.definition.steps[data.cursor.step]!).find((item) => item.field === 'on_timeout')
  if (!exit) throw new Error(`Step "${data.cursor.step}" has no deadline`)
  return {
    data: moveTo(data, exit.to),
    state: 'queued',
    finish: { status: 'failed', error: 'No answer arrived in time' },
  }
}

/** An operator repeats the step where the run stopped. */
export function retryStep(flow: Flow, data: RunData): Change {
  if (flow.definition.steps[data.cursor.step]!.type === 'handoff') {
    throw new Error('This run was handed to a person on purpose. Continue it at another step or cancel it')
  }
  return {
    data: {
      ...data,
      used: { visits: 0, tokens: 0 },
      cursor: { ...data.cursor, started: false, wrote: false, repeats: 0, retryApproved: true },
    },
    state: 'queued',
  }
}

/** An operator continues the run at a step of their choice. */
export function continueAt(flow: Flow, data: RunData, step: string): Change {
  if (!Object.hasOwn(flow.definition.steps, step)) throw new Error(`This flow has no step "${step}"`)
  return { data: { ...moveTo(data, step), used: { visits: 0, tokens: 0 } }, state: 'queued' }
}
