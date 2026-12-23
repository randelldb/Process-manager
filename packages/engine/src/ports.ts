import type { Json, JsonObject } from '@process-manager/flow'

/**
 * The outside world as the engine sees it. The engine has no network code of its own.
 *
 * Every call can throw. An error means "it may have happened", unless it is a
 * NotPerformed error. The engine never repeats a call that may have happened, except
 * when the flow marks the step as retry_safe or an operator asks for it.
 */
export interface Ports {
  model: ModelClient
  scripts: ScriptRunner
  mail: MailSender
  actions: ActionCaller
  tools: ToolCaller
}

/** Throw this only when it is certain that the call had no effect. */
export class NotPerformed extends Error {}

export interface CallContext {
  step: string
  visit: number
  /** The same for every repeat of this call. */
  key: string
  signal: AbortSignal
}

/** Whether an earlier call with the same key took effect. */
export type Lookup<Result> = { status: 'done'; result: Result } | { status: 'not_done' } | { status: 'unknown' }

export interface ScriptRunner {
  run(call: {
    path: string
    files: Readonly<Record<string, string>>
    input: Json
    /** Names only. The runner looks up the values. */
    secrets: readonly string[]
    network: readonly string[]
  }, context: CallContext): Promise<unknown>
}

export interface MailSender {
  reply(mail: { to: string; subject: string; body: string; inReplyTo: string }, context: CallContext):
    Promise<{ messageId: string }>
  /** Looks for a sent email by its key, for example in the Sent folder. */
  lookup?(context: CallContext): Promise<Lookup<{ messageId: string }>>
}

export interface ActionCaller {
  call(action: string, input: JsonObject, context: CallContext): Promise<unknown>
  lookup?(action: string, context: CallContext): Promise<Lookup<unknown>>
}

export interface ToolCaller {
  call(tool: string, input: Json, context: CallContext): Promise<unknown>
}

export interface ToolCall {
  id: string
  name: string
  input: Json
}

/** The complete content of a model request. Nothing else may be sent along. */
export interface ModelRequest {
  /** The model that the step names, as provider/model-name, or null for the default. */
  model: string | null
  instructions: string
  input: Json
  tools: { name: string; description: string; inputSchema: Json }[]
  outputSchema: Json
  /** What happened earlier in this same step. */
  transcript: (
    | { type: 'calls'; calls: ToolCall[] }
    | { type: 'result'; callId: string; ok: boolean; content: Json }
    | { type: 'output'; output: Json }
    | { type: 'correction'; message: string }
  )[]
}

export type ModelReply = { model: string; tokens: number } & (
  | { type: 'calls'; calls: ToolCall[] }
  | { type: 'output'; output: unknown }
)

export interface ModelClient {
  /** The context is for logs and tests. It must not be sent to the model. */
  respond(request: ModelRequest, context: CallContext): Promise<ModelReply>
}

/** Ports for an installation where nothing is connected yet. Every call fails and says so. */
export function unconnectedPorts(): Ports {
  const refuse = (what: string) => async (): Promise<never> => {
    throw new NotPerformed(`No ${what} is connected`)
  }
  return {
    model: { respond: refuse('AI provider') },
    scripts: { run: refuse('script runner') },
    mail: { reply: refuse('mailbox') },
    actions: { call: refuse('connector') },
    tools: { call: refuse('MCP server') },
  }
}
