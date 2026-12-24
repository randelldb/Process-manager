import { Hono } from 'hono';
import {
  processInputSchema,
  scriptInputSchema,
  scriptScopeSchema,
  scriptUpdateSchema,
  skillInputSchema,
  skillUpdateSchema,
  toolRegistry,
} from '@pm/shared';
import type { AppDeps } from '../app.ts';
import { badRequest } from '../services/errors.ts';
import { body } from './util.ts';

export function skillRoutes({ services }: AppDeps) {
  const skills = services.skills;
  return new Hono()
    .get('/', async (c) => c.json(await skills.list()))
    .get('/:name', async (c) => c.json(await skills.get(c.req.param('name'))))
    .post('/', async (c) => c.json(await skills.create(await body(c, skillInputSchema)), 201))
    .put('/:name', async (c) =>
      c.json(await skills.update(c.req.param('name'), await body(c, skillUpdateSchema))),
    )
    .delete('/:name', async (c) => {
      await skills.delete(c.req.param('name'));
      return c.body(null, 204);
    });
}

function scope(value: string) {
  const parsed = scriptScopeSchema.safeParse(value);
  if (!parsed.success) throw badRequest('Invalid script scope');
  return parsed.data;
}

export function scriptRoutes({ services }: AppDeps) {
  const scripts = services.scripts;
  return new Hono()
    .get('/', async (c) => {
      const s = c.req.query('scope');
      return c.json(await scripts.list(s ? [scope(s)] : undefined));
    })
    .get('/:scope/:name', async (c) =>
      c.json(await scripts.get(scope(c.req.param('scope')), c.req.param('name'))),
    )
    .post('/', async (c) => c.json(await scripts.create(await body(c, scriptInputSchema)), 201))
    .put('/:scope/:name', async (c) => {
      const input = await body(c, scriptUpdateSchema);
      return c.json(
        await scripts.update(scope(c.req.param('scope')), c.req.param('name'), input.content),
      );
    })
    .delete('/:scope/:name', async (c) => {
      await scripts.delete(scope(c.req.param('scope')), c.req.param('name'));
      return c.body(null, 204);
    });
}

export function processRoutes({ services }: AppDeps) {
  const processes = services.processes;
  return new Hono()
    .get('/', (c) => c.json(processes.list()))
    .get('/:id', (c) => c.json(processes.get(c.req.param('id'))))
    .post('/', async (c) => c.json(await processes.create(await body(c, processInputSchema)), 201))
    .put('/:id', async (c) =>
      c.json(await processes.update(c.req.param('id'), await body(c, processInputSchema))),
    )
    .delete('/:id', async (c) => {
      await processes.delete(c.req.param('id'));
      return c.body(null, 204);
    });
}

export function toolRoutes() {
  return new Hono().get('/', (c) => c.json(toolRegistry));
}
