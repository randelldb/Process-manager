import { Hono } from 'hono';
import { createSecretInputSchema, updateSecretInputSchema } from '@pm/shared';
import type { AppDeps } from '../app.ts';
import { body } from './util.ts';

export function secretRoutes({ services }: AppDeps) {
  return new Hono()
    .get('/', (c) => c.json(services.secrets.list()))
    .post('/', async (c) => {
      const input = await body(c, createSecretInputSchema);
      return c.json(services.secrets.create(input.name, input.value), 201);
    })
    .put('/:id', async (c) => {
      const input = await body(c, updateSecretInputSchema);
      return c.json(services.secrets.update(c.req.param('id'), input.value));
    })
    .delete('/:id', (c) => {
      services.secrets.delete(c.req.param('id'));
      return c.body(null, 204);
    });
}
