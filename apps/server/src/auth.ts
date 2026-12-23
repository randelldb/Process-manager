import { timingSafeEqual, createHash } from 'node:crypto';
import { verify } from '@node-rs/argon2';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie';
import type { Config } from './config.ts';

export const SESSION_COOKIE = 'pm_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

export type AuthVariables = { username: string };

function safeEqual(a: string, b: string): boolean {
  // Hash first so both buffers have equal length and the comparison is constant-time.
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export async function checkCredentials(
  config: Config,
  username: string,
  password: string,
): Promise<boolean> {
  const userOk = safeEqual(username, config.adminUsername);
  let passOk: boolean;
  if (config.adminPasswordHash) {
    passOk = await verify(config.adminPasswordHash, password).catch(() => false);
  } else {
    passOk = safeEqual(password, config.adminPassword ?? '');
  }
  return userOk && passOk;
}

export async function startSession(c: Context, config: Config, username: string): Promise<void> {
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  await setSignedCookie(c, SESSION_COOKIE, `${username}|${expiresAt}`, config.sessionSecret, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: new URL(c.req.url).protocol === 'https:',
    path: '/',
    maxAge: SESSION_TTL_SECONDS,
  });
}

export function endSession(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
}

export async function readSession(c: Context, config: Config): Promise<string | undefined> {
  const value = await getSignedCookie(c, config.sessionSecret, SESSION_COOKIE);
  if (!value) return undefined;
  const sep = value.lastIndexOf('|');
  const username = value.slice(0, sep);
  const expiresAt = Number(value.slice(sep + 1));
  if (!Number.isFinite(expiresAt) || expiresAt * 1000 < Date.now()) return undefined;
  if (username !== config.adminUsername) return undefined;
  return username;
}

/** Rejects every request without a valid session cookie. */
export function requireAuth(config: Config): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const username = await readSession(c, config);
    if (!username) return c.json({ error: 'Not logged in' }, 401);
    c.set('username', username);
    await next();
  };
}

/** Very small in-memory brute-force protection for the login route. */
export class LoginThrottle {
  private failures = new Map<string, { count: number; until: number }>();

  check(key: string): number {
    const entry = this.failures.get(key);
    if (!entry) return 0;
    const wait = entry.until - Date.now();
    return wait > 0 ? wait : 0;
  }

  /** Records a failure. After `allowed` failures, wait 2^n seconds (capped at 5 minutes). */
  fail(key: string, allowed = 5): void {
    const entry = this.failures.get(key) ?? { count: 0, until: 0 };
    entry.count += 1;
    entry.until =
      entry.count >= allowed
        ? Date.now() + Math.min(2 ** (entry.count - allowed + 1), 300) * 1000
        : 0;
    this.failures.set(key, entry);
  }

  succeed(key: string): void {
    this.failures.delete(key);
  }
}
