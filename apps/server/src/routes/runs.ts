import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { RunPush } from '@pm/engine';
import { startRunInputSchema } from '@pm/shared';
import type { AppDeps } from '../app.ts';
import { body } from './util.ts';

export function runRoutes({ services, bus }: AppDeps) {
  const runs = services.runs;
  return new Hono()
    .get('/', (c) => c.json(runs.list({ processId: c.req.query('processId') })))
    .get('/:id', (c) => c.json(runs.detail(c.req.param('id'))))
    .get('/:id/events', (c) =>
      c.json(runs.events(c.req.param('id'), Number(c.req.query('after') ?? 0))),
    )
    .post('/:id/restart', (c) => c.json(runs.restart(c.req.param('id')), 201))
    .get('/:id/stream', (c) => {
      const runId = c.req.param('id');
      runs.summary(runId); // 404 for unknown runs
      const after = Number(c.req.header('last-event-id') ?? c.req.query('after') ?? 0) || 0;
      return streamSSE(c, async (stream) => {
        let lastId = after;
        const queue: RunPush[] = [];
        let wake: (() => void) | undefined;
        // Subscribe before reading the backlog so nothing is missed in between.
        const unsubscribe = bus.subscribe(runId, (push) => {
          queue.push(push);
          wake?.();
        });
        stream.onAbort(() => {
          unsubscribe();
          wake?.();
        });
        try {
          for (const event of runs.events(runId, lastId)) {
            await stream.writeSSE({
              id: String(event.id),
              event: 'event',
              data: JSON.stringify(event),
            });
            lastId = event.id;
          }
          while (!stream.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
                setTimeout(resolve, 15_000);
              });
              wake = undefined;
              if (queue.length === 0 && !stream.aborted)
                await stream.writeSSE({ event: 'ping', data: '' });
              continue;
            }
            const push = queue.shift()!;
            if (push.kind === 'event') {
              if (push.event.id <= lastId) continue;
              const { runId: _r, ...event } = push.event;
              await stream.writeSSE({
                id: String(event.id),
                event: 'event',
                data: JSON.stringify(event),
              });
              lastId = event.id;
            } else {
              await stream.writeSSE({ event: 'update', data: '{}' });
            }
          }
        } finally {
          unsubscribe();
        }
      });
    });
}

export function processRunRoutes({ services }: AppDeps) {
  return new Hono().post('/:id/run', async (c) => {
    const input = await body(c, startRunInputSchema);
    return c.json(services.runs.create(c.req.param('id'), input.input), 201);
  });
}
