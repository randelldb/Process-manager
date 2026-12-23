import { Hono } from 'hono';
import { loginInputSchema } from '@pm/shared';
import { checkCredentials, endSession, LoginThrottle, readSession, startSession } from '../auth.ts';
import type { AppDeps } from '../app.ts';
import { body } from './util.ts';

export function authRoutes({ config }: AppDeps) {
  const throttle = new LoginThrottle();
  return new Hono()
    .post('/login', async (c) => {
      const input = await body(c, loginInputSchema);
      const key = c.req.header('x-forwarded-for') ?? 'local';
      const wait = throttle.check(key);
      if (wait > 0) {
        return c.json(
          { error: `Too many attempts. Try again in ${Math.ceil(wait / 1000)}s.` },
          429,
        );
      }
      if (!(await checkCredentials(config, input.username, input.password))) {
        throttle.fail(key);
        return c.json({ error: 'Invalid username or password' }, 401);
      }
      throttle.succeed(key);
      await startSession(c, config, input.username);
      return c.json({ username: input.username });
    })
    .post('/logout', (c) => {
      endSession(c);
      return c.json({ ok: true });
    })
    .get('/me', async (c) => {
      const username = await readSession(c, config);
      if (!username) return c.json({ error: 'Not logged in' }, 401);
      return c.json({ username });
    });
}
