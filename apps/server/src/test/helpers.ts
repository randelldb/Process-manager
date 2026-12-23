import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '@pm/db';
import { createApp, createServices, type EngineApi } from '../app.ts';
import { RunBus } from '../bus.ts';
import { loadConfig } from '../config.ts';
import { createRuntime } from '../runtime.ts';

export function testConfig(overrides: Record<string, string> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'pm-test-'));
  return loadConfig({
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD: 'correct horse',
    SESSION_SECRET: 'x'.repeat(40),
    MASTER_KEY: randomBytes(32).toString('base64'),
    DATA_DIR: dataDir,
    RUNNER_USER: '',
    ...overrides,
  });
}

export function testApp(engine: Partial<EngineApi> = {}) {
  const config = testConfig();
  const db = openDatabase(':memory:');
  const services = createServices(config, db);
  const fullEngine: EngineApi = {
    testConnection: async () => 'hello',
    runs: { answerHumanRequest: () => ({ ok: false, reason: 'not_found' }) },
    ...engine,
  };
  const app = createApp({
    config,
    db,
    services,
    engine: fullEngine,
    bus: new RunBus(),
    onRunQueued: () => {},
    mail: { reload: async () => {} },
    assistant: undefined as never,
  });
  return { app, config, db, services };
}

/** The full runtime (worker, engine, sandbox in direct mode) on a temporary data dir. */
export function testRuntime(overrides: Record<string, string> = {}) {
  const config = testConfig(overrides);
  const runtime = createRuntime(config, { db: openDatabase(':memory:'), pollMs: 50 });
  return { ...runtime, config };
}

/** Logs in and returns a cookie header value for further requests. */
export async function login(app: ReturnType<typeof testApp>['app']): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'correct horse' }),
  });
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

export function jsonRequest(cookie: string, method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { cookie, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}
