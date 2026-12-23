import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError } from '@ai-sdk/provider';
import { Agent } from '@mastra/core/agent';

// Mastra ships optional usage telemetry. This app is self-hosted: keep it off.
process.env.MASTRA_TELEMETRY_DISABLED ??= '1';

/** Connection details for the single OpenAI-compatible endpoint. */
export type LlmConnection = { baseUrl: string; model: string; apiKey: string };

export function createModel(connection: LlmConnection) {
  const provider = createOpenAICompatible({
    name: 'custom',
    baseURL: connection.baseUrl.replace(/\/+$/, ''),
    apiKey: connection.apiKey,
    includeUsage: true,
  });
  return withoutRetries(provider.chatModel(connection.model));
}

/**
 * Makes every model error non-retryable. Mastra retries failed model calls (with back-off) and
 * does not honour `maxRetries: 0` everywhere; the product rule is "no automatic retries", so the
 * first failure must fail the run.
 */
function withoutRetries<
  M extends { doGenerate: (o: never) => unknown; doStream: (o: never) => unknown },
>(model: M): M {
  const noRetry = (err: unknown): never => {
    if (APICallError.isInstance(err)) {
      Object.defineProperty(err, 'isRetryable', { value: false });
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new APICallError({
      message,
      url: '',
      requestBodyValues: {},
      isRetryable: false,
      cause: err,
    });
  };
  const wrap = (fn: (o: never) => unknown) => async (options: never) => {
    try {
      return await fn(options);
    } catch (err) {
      return noRetry(err);
    }
  };
  return new Proxy(model, {
    get(target, prop, receiver) {
      if (prop === 'doGenerate') return wrap(target.doGenerate.bind(target));
      if (prop === 'doStream') return wrap(target.doStream.bind(target));
      return Reflect.get(target, prop, receiver);
    },
  });
}

/** Sends a tiny prompt to the endpoint and returns the reply text. Throws on failure. */
export async function testConnection(connection: LlmConnection): Promise<string> {
  const agent = new Agent({
    id: 'connection-test',
    name: 'connection-test',
    instructions: 'You are a connection test. Reply with a short greeting.',
    model: createModel(connection),
  });
  const result = await agent.generate(
    [{ role: 'user', content: 'Say hello in five words or fewer.' }],
    {
      maxSteps: 1,
      abortSignal: AbortSignal.timeout(30_000),
    },
  );
  const text = result.text.trim();
  if (!text) throw new Error('The endpoint answered, but the reply was empty.');
  return text;
}
