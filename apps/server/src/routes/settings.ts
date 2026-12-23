import { Hono } from 'hono';
import {
  runLimitsSchema,
  systemPromptSchema,
  updateLlmSettingsInputSchema,
  updateWebSearchSettingsInputSchema,
  type TestConnectionResult,
} from '@pm/shared';
import type { AppDeps } from '../app.ts';
import { body } from './util.ts';

export function settingsRoutes({ services, engine }: AppDeps) {
  const s = services.settings;
  return new Hono()
    .get('/', (c) => c.json(s.get()))
    .put('/llm', async (c) => c.json(s.updateLlm(await body(c, updateLlmSettingsInputSchema))))
    .put('/web-search', async (c) =>
      c.json(s.updateWebSearch(await body(c, updateWebSearchSettingsInputSchema))),
    )
    .put('/limits', async (c) => c.json(s.updateLimits(await body(c, runLimitsSchema))))
    .put('/system-prompt', async (c) => {
      const input = await body(c, systemPromptSchema);
      return c.json({ systemPrompt: s.updateSystemPrompt(input.systemPrompt) });
    })
    .post('/llm/test', async (c) => {
      const connection = s.llmConnection();
      if (!connection) {
        return c.json<TestConnectionResult>({
          ok: false,
          error: 'Set the base URL, model and API key first.',
        });
      }
      try {
        const reply = await engine.testConnection(connection);
        return c.json<TestConnectionResult>({ ok: true, reply });
      } catch (err) {
        return c.json<TestConnectionResult>({ ok: false, error: errorMessage(err) });
      }
    });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
