import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runTurn, type TurnEvent } from './agent.ts';
import { startFakeLlm } from './testing/fake-llm.ts';

describe('runTurn', () => {
  let llm: Awaited<ReturnType<typeof startFakeLlm>>;
  beforeAll(async () => {
    llm = await startFakeLlm((req) => {
      const toolMsgs = req.messages.filter((m) => m.role === 'tool').length;
      if (req.tools?.some((t) => t.function.name === 'ask_human') && toolMsgs === 0) {
        return {
          toolCalls: [{ name: 'ask_human', args: { question: 'Which vendor?' }, id: 'call_q' }],
        };
      }
      if (toolMsgs === 0)
        return { text: 'Let me echo.', toolCalls: [{ name: 'echo', args: { value: 'hi' } }] };
      return {
        toolCalls: [{ name: 'complete_step', args: { output: 'all done' } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      };
    });
  });
  afterAll(() => llm.close());

  const connection = () => ({ baseUrl: llm.url, model: 'fake', apiKey: 'test-key' });

  it('runs tools, stops after complete_step and reports usage and events', async () => {
    const events: TurnEvent[] = [];
    const result = await runTurn({
      connection: connection(),
      system: 'You are a test',
      messages: [{ role: 'user', content: 'Go' }],
      tools: {
        echo: {
          description: 'Echo',
          input: z.object({ value: z.string() }),
          execute: async (i) => ({ echoed: (i as { value: string }).value }),
        },
        complete_step: {
          description: 'Done',
          input: z.object({ output: z.string() }),
          execute: async () => ({ ok: true }),
        },
      },
      stopAfter: ['complete_step'],
      maxSteps: 10,
      signal: new AbortController().signal,
      onEvent: (e) => events.push(e),
    });
    expect(result.stopCalls).toEqual([
      expect.objectContaining({ toolName: 'complete_step', args: { output: 'all done' } }),
    ]);
    expect(result.inputTokens).toBe(110);
    expect(result.outputTokens).toBe(25);
    expect(result.messages.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant', 'tool']);
    expect(JSON.parse(JSON.stringify(result.messages))).toEqual(result.messages);
    expect(
      events.filter((e) => e.type === 'tool_call').map((e) => (e as { toolName: string }).toolName),
    ).toEqual(['echo', 'complete_step']);
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({
      result: { echoed: 'hi' },
    });
    expect(events.find((e) => e.type === 'text')).toMatchObject({ text: 'Let me echo.' });
    // The model saw the system prompt.
    expect(llm.requests[0]?.messages[0]).toMatchObject({
      role: 'system',
      content: 'You are a test',
    });
  });

  it('ends the turn on a tool without execute and can continue with its result later', async () => {
    const tools = {
      ask_human: { description: 'Ask', input: z.object({ question: z.string() }) },
    };
    const base = {
      connection: connection(),
      system: 's',
      tools,
      stopAfter: [],
      maxSteps: 5,
      signal: new AbortController().signal,
      onEvent: () => {},
    };
    const first = await runTurn({ ...base, messages: [{ role: 'user', content: 'Go' }] });
    expect(first.pendingCall).toEqual({
      toolName: 'ask_human',
      toolCallId: 'call_q',
      args: { question: 'Which vendor?' },
    });

    const history = [
      { role: 'user' as const, content: 'Go' },
      ...first.messages,
      {
        role: 'tool' as const,
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_q',
            toolName: 'ask_human',
            output: { type: 'json', value: { answer: 'Acme' } },
          },
        ],
      },
    ];
    const n = llm.requests.length;
    await runTurn({
      ...base,
      tools: {
        ...tools,
        complete_step: {
          description: 'Done',
          input: z.object({ output: z.string() }),
          execute: async () => ({}),
        },
      },
      stopAfter: ['complete_step'],
      messages: history,
    });
    const sent = JSON.stringify(llm.requests[n]?.messages);
    expect(sent).toContain('Acme');
  });
});
