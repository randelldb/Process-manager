import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { createModel, type LlmConnection } from './model.ts';

/**
 * The only place that drives Mastra's agent loop. Everything around it (steps, persistence,
 * limits) works with plain JSON messages, so another framework only has to re-implement this
 * file.
 */

/** A message in AI SDK ModelMessage shape, stored as JSON. */
export type ChatMessage = { role: 'user' | 'assistant' | 'tool' | 'system'; content: unknown };

export type TurnTool = {
  description: string;
  input: import('zod').ZodObject;
  /** Without execute, a call to this tool ends the turn and is returned as `pendingCall`. */
  execute?: (input: unknown, meta: { toolCallId: string }) => Promise<unknown>;
};

export type TurnEvent =
  | { type: 'tool_call'; toolCallId: string; toolName: string; args: unknown }
  | {
      type: 'tool_result';
      toolCallId: string;
      toolName: string;
      result: unknown;
      isError?: boolean;
    }
  | { type: 'text'; text: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number };

export type TurnInput = {
  connection: LlmConnection;
  system: string;
  messages: ChatMessage[];
  tools: Record<string, TurnTool>;
  /** Tool names that end the turn right after they ran (e.g. complete_step). */
  stopAfter: string[];
  maxSteps: number;
  signal: AbortSignal;
  onEvent: (event: TurnEvent) => void;
};

export type TurnResult = {
  /** New messages produced in this turn, to append to the conversation. */
  messages: ChatMessage[];
  inputTokens: number;
  outputTokens: number;
  /** Calls of tools in `stopAfter`, in order. */
  stopCalls: { toolName: string; toolCallId: string; args: unknown }[];
  /** A call of a tool without execute that is waiting for a result. */
  pendingCall?: { toolName: string; toolCallId: string; args: unknown };
  text: string;
  finishReason: string;
};

type AnyToolCall = { toolCallId: string; toolName: string; args?: unknown; input?: unknown };

export async function runTurn(input: TurnInput): Promise<TurnResult> {
  const mastraTools = Object.fromEntries(
    Object.entries(input.tools).map(([id, t]) => [
      id,
      createTool({
        id,
        description: t.description,
        inputSchema: t.input,
        ...(t.execute
          ? {
              execute: async (args: unknown, ctx: { agent?: { toolCallId?: string } }) =>
                t.execute!(args, { toolCallId: ctx?.agent?.toolCallId ?? '' }),
            }
          : {}),
      }),
    ]),
  );

  const agent = new Agent({
    id: 'process-runner',
    name: 'process-runner',
    instructions: input.system,
    model: createModel(input.connection),
    tools: mastraTools,
  });

  const stopSet = new Set(input.stopAfter);
  const result = await agent.generate(
    input.messages as never,
    {
      maxSteps: input.maxSteps,
      abortSignal: input.signal,
      stopWhen: ({ steps }: { steps: { toolCalls?: AnyToolCall[] }[] }) =>
        steps.at(-1)?.toolCalls?.some((c) => stopSet.has(c.toolName)) ?? false,
      onChunk: (chunk: { type: string; payload?: Record<string, unknown> }) => {
        const p = chunk.payload ?? {};
        if (chunk.type === 'tool-call') {
          input.onEvent({
            type: 'tool_call',
            toolCallId: String(p.toolCallId),
            toolName: String(p.toolName),
            args: p.args,
          });
        } else if (chunk.type === 'tool-result' || chunk.type === 'tool-error') {
          input.onEvent({
            type: 'tool_result',
            toolCallId: String(p.toolCallId),
            toolName: String(p.toolName),
            result: chunk.type === 'tool-error' ? { error: String(p.error) } : p.result,
            ...(chunk.type === 'tool-error' || p.isError ? { isError: true } : {}),
          });
        }
      },
      onStepFinish: (step: {
        text?: string;
        usage?: { inputTokens?: number; outputTokens?: number };
      }) => {
        if (step.text?.trim()) input.onEvent({ type: 'text', text: step.text });
        input.onEvent({
          type: 'usage',
          inputTokens: step.usage?.inputTokens ?? 0,
          outputTokens: step.usage?.outputTokens ?? 0,
        });
      },
    } as never,
  );

  const r = result as unknown as {
    response?: { messages?: ChatMessage[] };
    totalUsage?: { inputTokens?: number; outputTokens?: number };
    steps?: {
      toolCalls?: { payload?: AnyToolCall }[];
      toolResults?: { payload?: { toolCallId: string } }[];
    }[];
    text?: string;
    finishReason?: string;
    error?: unknown;
  };
  if (r.error) throw r.error instanceof Error ? r.error : new Error(String(r.error));

  const messages = (r.response?.messages ?? []).filter(
    (m) => !(m.role === 'tool' && Array.isArray(m.content) && m.content.length === 0),
  );

  const calls: AnyToolCall[] = [];
  const answered = new Set<string>();
  for (const step of r.steps ?? []) {
    for (const c of step.toolCalls ?? []) if (c.payload) calls.push(c.payload);
    for (const t of step.toolResults ?? []) if (t.payload) answered.add(t.payload.toolCallId);
  }
  const args = (c: AnyToolCall) => c.args ?? c.input;
  const stopCalls = calls
    .filter((c) => stopSet.has(c.toolName))
    .map((c) => ({ toolName: c.toolName, toolCallId: c.toolCallId, args: args(c) }));
  const pending = calls.find(
    (c) => !input.tools[c.toolName]?.execute && !answered.has(c.toolCallId),
  );

  return {
    messages,
    inputTokens: r.totalUsage?.inputTokens ?? 0,
    outputTokens: r.totalUsage?.outputTokens ?? 0,
    stopCalls,
    ...(pending
      ? {
          pendingCall: {
            toolName: pending.toolName,
            toolCallId: pending.toolCallId,
            args: args(pending),
          },
        }
      : {}),
    text: r.text ?? '',
    finishReason: r.finishReason ?? 'unknown',
  };
}

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool_result'; toolCallId: string; toolName: string; result: unknown };

/**
 * A streamed agent turn (for the assistant chat): text arrives as deltas, tools run as the model
 * calls them. Returns the new messages to append to the conversation.
 */
export async function streamTurn(input: {
  connection: LlmConnection;
  system: string;
  messages: ChatMessage[];
  tools: Record<string, TurnTool>;
  maxSteps: number;
  signal: AbortSignal;
  onEvent: (event: StreamEvent) => void;
}): Promise<{ messages: ChatMessage[]; text: string; inputTokens: number; outputTokens: number }> {
  const agent = new Agent({
    id: 'assistant',
    name: 'assistant',
    instructions: input.system,
    model: createModel(input.connection),
    tools: Object.fromEntries(
      Object.entries(input.tools).map(([id, t]) => [
        id,
        createTool({
          id,
          description: t.description,
          inputSchema: t.input,
          execute: async (args: unknown, ctx: { agent?: { toolCallId?: string } }) =>
            t.execute!(args, { toolCallId: ctx?.agent?.toolCallId ?? '' }),
        }),
      ]),
    ),
  });
  const out = await agent.stream(
    input.messages as never,
    {
      maxSteps: input.maxSteps,
      abortSignal: input.signal,
    } as never,
  );
  const stream = out as unknown as {
    fullStream: AsyncIterable<{ type: string; payload?: Record<string, unknown> }>;
    getFullOutput(): Promise<{
      response?: { messages?: ChatMessage[] };
      text?: string;
      totalUsage?: { inputTokens?: number; outputTokens?: number };
      error?: unknown;
    }>;
  };
  for await (const chunk of stream.fullStream) {
    const p = chunk.payload ?? {};
    if (chunk.type === 'text-delta') input.onEvent({ type: 'text', delta: String(p.text ?? '') });
    else if (chunk.type === 'tool-call') {
      input.onEvent({
        type: 'tool_call',
        toolCallId: String(p.toolCallId),
        toolName: String(p.toolName),
        args: p.args,
      });
    } else if (chunk.type === 'tool-result' || chunk.type === 'tool-error') {
      input.onEvent({
        type: 'tool_result',
        toolCallId: String(p.toolCallId),
        toolName: String(p.toolName),
        result: chunk.type === 'tool-error' ? { error: String(p.error) } : p.result,
      });
    } else if (chunk.type === 'error') {
      const e = p.error;
      throw e instanceof Error ? e : new Error(String((e as { message?: string })?.message ?? e));
    }
  }
  const full = await stream.getFullOutput();
  if (full.error) throw full.error instanceof Error ? full.error : new Error(String(full.error));
  return {
    messages: (full.response?.messages ?? []).filter(
      (m) => !(m.role === 'tool' && Array.isArray(m.content) && m.content.length === 0),
    ),
    text: full.text ?? '',
    inputTokens: full.totalUsage?.inputTokens ?? 0,
    outputTokens: full.totalUsage?.outputTokens ?? 0,
  };
}
