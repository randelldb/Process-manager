import { Hono } from 'hono';
import { emailTriggerInputSchema, startInboundInputSchema } from '@pm/shared';
import type { AppDeps } from '../app.ts';
import { body } from './util.ts';

export function triggerRoutes({ services, mail }: AppDeps) {
  const triggers = services.triggers;
  return new Hono()
    .get('/', (c) => c.json(triggers.list()))
    .post('/', async (c) => {
      const created = triggers.create(await body(c, emailTriggerInputSchema));
      await mail.reload();
      return c.json(created, 201);
    })
    .put('/:id', async (c) => {
      const updated = triggers.update(c.req.param('id'), await body(c, emailTriggerInputSchema));
      await mail.reload();
      return c.json(updated);
    })
    .delete('/:id', async (c) => {
      triggers.delete(c.req.param('id'));
      await mail.reload();
      return c.body(null, 204);
    });
}

export function inboundRoutes({ services }: AppDeps) {
  const inbound = services.inbound;
  return new Hono()
    .get('/', (c) => c.json(inbound.list()))
    .post('/:id/start', async (c) => {
      const input = await body(c, startInboundInputSchema);
      return c.json(inbound.start(c.req.param('id'), input.processId), 201);
    })
    .post('/:id/dismiss', (c) => {
      inbound.dismiss(c.req.param('id'));
      return c.json({ ok: true });
    });
}
