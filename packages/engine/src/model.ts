import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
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
  return provider.chatModel(connection.model);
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
