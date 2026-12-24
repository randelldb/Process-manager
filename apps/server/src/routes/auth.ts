import { getConnInfo } from '@hono/node-server/conninfo';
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
      // The socket address, not X-Forwarded-For: that header can be set by anyone, including an
      // agent inside the container calling localhost. A global key also limits distributed tries.
      const key = remoteAddress(c);
      const wait = Math.max(throttle.check(key), throttle.check('*'));
      if (wait > 0) {
        return c.json(
          { error: `Too many attempts. Try again in ${Math.ceil(wait / 1000)}s.` },
          429,
        );
      }
      if (!(await checkCredentials(config, input.username, input.password))) {
        throttle.fail(key);
        throttle.fail('*', 20);
        return c.json({ error: 'Invalid username or password' }, 401);
      }
      throttle.succeed(key);
      throttle.succeed('*');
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

function remoteAddress(c: Parameters<typeof getConnInfo>[0]): string {
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    // app.request() in tests has no socket.
    return 'unknown';
  }
}
