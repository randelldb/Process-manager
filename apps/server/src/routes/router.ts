import { Hono } from 'hono';
import { routerInstructionsInputSchema } from '@pm/shared';
import type { AppDeps } from '../app.ts';
import { body } from './util.ts';

export function routerRoutes({ services }: AppDeps) {
  const r = services.router;
  return new Hono()
    .get('/', async (c) => c.json(await r.get()))
    .put('/', async (c) =>
      c.json(await r.update((await body(c, routerInstructionsInputSchema)).instructions)),
    )
    .post('/reset', async (c) => c.json(await r.reset()));
}
