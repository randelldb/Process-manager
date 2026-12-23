import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { type StreamEvent, streamTurn } from './agent.ts';
import { startFakeLlm } from './testing/fake-llm.ts';

describe('streamTurn', () => {
  let llm: Awaited<ReturnType<typeof startFakeLlm>>;
  beforeAll(async () => {
    llm = await startFakeLlm((req) =>
      req.messages.some((m) => m.role === 'tool')
        ? { text: 'Created the skill check-licence.' }
        : {
            text: 'Sure. ',
            toolCalls: [{ name: 'create_skill', args: { name: 'check-licence' } }],
          },
    );
  });
  afterAll(() => llm.close());

  it('streams text and tool events and returns the new messages', async () => {
    const events: StreamEvent[] = [];
    const result = await streamTurn({
      connection: { baseUrl: llm.url, model: 'f', apiKey: 'test-key' },
      system: 'assistant',
      messages: [{ role: 'user', content: 'make a skill' }],
      tools: {
        create_skill: {
          description: 'c',
          input: z.object({ name: z.string() }),
          execute: async (i) => ({ created: (i as { name: string }).name }),
        },
      },
      maxSteps: 5,
      signal: new AbortController().signal,
      onEvent: (e) => events.push(e),
    });
    expect(
      events
        .filter((e) => e.type === 'text')
        .map((e) => (e as { delta: string }).delta)
        .join(''),
    ).toBe('Sure. Created the skill check-licence.');
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({
      toolName: 'create_skill',
      result: { created: 'check-licence' },
    });
    expect(result.messages.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant']);
    expect(result.text).toContain('Created the skill');
  });
});
