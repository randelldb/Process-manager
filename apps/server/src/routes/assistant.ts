import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { assistantMessageInputSchema } from '@pm/shared';
import type { AppDeps } from '../app.ts';
import type { AssistantEvent } from '../assistant/assistant.ts';
import { HttpError } from '../services/errors.ts';
import { body } from './util.ts';

const SESSION_ID = /^[0-9a-f-]{36}$/;

export function assistantRoutes({ assistant }: AppDeps) {
  const sessionId = (id: string) => {
    if (!SESSION_ID.test(id)) throw new HttpError(400, 'Invalid session id');
    return id;
  };
  return (
    new Hono()
      .get('/sessions', (c) => c.json(assistant.sessions()))
      .get('/sessions/:id', (c) => c.json(assistant.messages(sessionId(c.req.param('id')))))
      .delete('/sessions/:id', (c) => {
        assistant.deleteSession(sessionId(c.req.param('id')));
        return c.body(null, 204);
      })
      // Streams the reply as server-sent events: text, tool_call, tool_result, change, error, done.
      .post('/sessions/:id/messages', async (c) => {
        const id = sessionId(c.req.param('id'));
        const input = await body(c, assistantMessageInputSchema);
        return streamSSE(c, async (stream) => {
          const controller = new AbortController();
          stream.onAbort(() => controller.abort());
          const queue: AssistantEvent[] = [];
          let wake: (() => void) | undefined;
          let finished = false;
          const work = assistant
            .send(
              id,
              input.text,
              (e) => {
                queue.push(e);
                wake?.();
              },
              controller.signal,
            )
            .catch((err) =>
              queue.push({
                type: 'error',
                message: err instanceof Error ? err.message : String(err),
              }),
            )
            .finally(() => {
              finished = true;
              wake?.();
            });
          while (!finished || queue.length) {
            if (!queue.length) {
              await new Promise<void>((r) => (wake = r));
              wake = undefined;
              continue;
            }
            const e = queue.shift()!;
            await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
          }
          await work;
        });
      })
  );
}
