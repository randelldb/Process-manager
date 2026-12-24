import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testConnection } from './model.ts';
import { startFakeLlm } from './testing/fake-llm.ts';

describe('testConnection', () => {
  let llm: Awaited<ReturnType<typeof startFakeLlm>>;
  beforeAll(async () => {
    llm = await startFakeLlm(() => ({ text: 'Hello from the fake model' }));
  });
  afterAll(() => llm.close());

  it('returns the reply of an OpenAI-compatible endpoint', async () => {
    const reply = await testConnection({ baseUrl: llm.url, model: 'fake-1', apiKey: 'test-key' });
    expect(reply).toBe('Hello from the fake model');
    expect(llm.requests.at(-1)?.model).toBe('fake-1');
  });

  it('fails with a wrong API key', async () => {
    await expect(
      testConnection({ baseUrl: llm.url, model: 'fake-1', apiKey: 'wrong' }),
    ).rejects.toThrow();
  });
});
