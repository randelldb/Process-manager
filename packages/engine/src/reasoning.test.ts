import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runTurn, streamTurn } from './agent.ts';
import { startFakeLlm, type FakeRequest } from './testing/fake-llm.ts';

/**
 * A fake that behaves like Mistral with a reasoning model: it returns `reasoning_content`, and
 * rejects (422) any request that sends `reasoning_content` back in an assistant message.
 */
function mistralLike(req: FakeRequest) {
  if (req.messages.some((m) => m.role === 'assistant' && 'reasoning_content' in m)) {
    return {
      error: {
        status: 422,
        body: { detail: [{ type: 'extra_forbidden', msg: 'Extra inputs are not permitted' }] },
      },
    };
  }
  const done = req.messages.some((m) => m.role === 'tool');
  return done
    ? { reasoning: 'Wrap up.', text: 'Done.' }
    : { reasoning: 'I should call echo.', toolCalls: [{ name: 'echo', args: { value: 'x' } }] };
}

const echo = {
  echo: {
    description: 'Echo',
    input: z.object({ value: z.string() }),
    execute: async (i: unknown) => ({ echoed: (i as { value: string }).value }),
  },
};

describe('reasoning models', () => {
  let llm: Awaited<ReturnType<typeof startFakeLlm>>;
  beforeAll(async () => {
    llm = await startFakeLlm(mistralLike);
  });
  afterAll(() => llm.close());
  const base = () => ({
    connection: { baseUrl: llm.url, model: 'm', apiKey: 'test-key' },
    system: 's',
    messages: [{ role: 'user' as const, content: 'go' }],
    tools: echo,
    maxSteps: 5,
    signal: new AbortController().signal,
    onEvent: () => {},
  });

  it('does not send reasoning back to the endpoint (generate)', async () => {
    const result = await runTurn({ ...base(), stopAfter: [] });
    expect(result.messages.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant']);
    // Continuing the conversation from the stored messages also works.
    const again = await runTurn({
      ...base(),
      messages: [...base().messages, ...result.messages, { role: 'user', content: 'more' }],
      stopAfter: [],
    });
    expect(again.messages.length).toBeGreaterThan(0);
  });

  it('does not send reasoning back to the endpoint (stream)', async () => {
    const result = await streamTurn(base());
    expect(result.text).toContain('Done.');
  });
});

describe('model errors', () => {
  let llm: Awaited<ReturnType<typeof startFakeLlm>>;
  beforeAll(async () => {
    llm = await startFakeLlm(() => ({
      error: { status: 422, body: { detail: [{ msg: 'Extra inputs are not permitted' }] } },
    }));
  });
  afterAll(() => llm.close());

  it('reports status and response body, but not the request', async () => {
    const err = await runTurn({
      connection: { baseUrl: llm.url, model: 'm', apiKey: 'test-key' },
      system: 's',
      messages: [{ role: 'user', content: 'SECRET-PROMPT-CONTENT' }],
      tools: echo,
      stopAfter: [],
      maxSteps: 2,
      signal: new AbortController().signal,
      onEvent: () => {},
    }).then(
      () => new Error('expected the call to fail'),
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('422');
    expect(err.message).toContain('Extra inputs are not permitted');
    expect(JSON.stringify({ ...err, message: err.message })).not.toContain('SECRET-PROMPT-CONTENT');
    expect(llm.requests).toHaveLength(1);
  });
});
