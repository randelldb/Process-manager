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
  return wrapModel(provider.chatModel(connection.model));
}

type PromptMessage = { role: string; content: unknown };

/**
 * Removes reasoning parts from earlier assistant messages. Reasoning models (e.g. Mistral's)
 * return `reasoning_content`; the OpenAI-compatible provider would send it back on the next call,
 * and strict endpoints such as Mistral reject that field with 422. The model does not need its
 * own earlier reasoning to continue.
 */
export function stripReasoning<T extends { prompt?: unknown }>(options: T): T {
  if (!Array.isArray(options.prompt)) return options;
  const prompt = (options.prompt as PromptMessage[]).map((m) =>
    m.role === 'assistant' && Array.isArray(m.content)
      ? {
          ...m,
          content: (m.content as { type?: string }[]).filter((p) => p.type !== 'reasoning'),
        }
      : m,
  );
  return { ...options, prompt };
}

const MAX_ERROR_BODY = 500;

/**
 * Turns any model error into a compact, non-retryable APICallError: the message includes the
 * HTTP status and (shortened) response body, so the run shows *why* the call failed, while the
 * request body (the whole prompt, including e-mail content) and response headers are dropped so
 * they do not end up in the logs.
 */
export function toModelError(err: unknown): APICallError {
  if (APICallError.isInstance(err)) {
    const body = (err.responseBody ?? '').trim();
    const detail = body.length > MAX_ERROR_BODY ? `${body.slice(0, MAX_ERROR_BODY)}…` : body;
    const status = err.statusCode ? `${err.statusCode} ` : '';
    return new APICallError({
      message: `LLM call failed: ${status}${err.message}${detail ? ` — ${detail}` : ''}`,
      url: err.url,
      requestBodyValues: {},
      statusCode: err.statusCode,
      isRetryable: false,
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new APICallError({ message, url: '', requestBodyValues: {}, isRetryable: false });
}

/**
 * Wraps the provider model:
 * - strips reasoning from the prompt (see `stripReasoning`);
 * - makes every error non-retryable. Mastra retries failed model calls (with back-off) and does
 *   not honour `maxRetries: 0` everywhere; the product rule is "no automatic retries", so the
 *   first failure must fail the run.
 */
function wrapModel<
  M extends { doGenerate: (o: never) => unknown; doStream: (o: never) => unknown },
>(model: M): M {
  const wrap = (fn: (o: never) => unknown) => async (options: never) => {
    try {
      return await fn(stripReasoning(options as { prompt?: unknown }) as never);
    } catch (err) {
      throw toModelError(err);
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
