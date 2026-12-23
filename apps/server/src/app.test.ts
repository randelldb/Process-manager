import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { secrets } from '@pm/db';
import { jsonRequest, login, testApp } from './test/helpers.ts';

describe('auth', () => {
  it('serves health without login', async () => {
    const { app } = testApp();
    expect((await app.request('/api/health')).status).toBe(200);
  });

  it('protects API routes', async () => {
    const { app } = testApp();
    for (const path of ['/api/settings', '/api/secrets']) {
      expect((await app.request(path)).status).toBe(401);
    }
  });

  it('rejects wrong credentials', async () => {
    const { app } = testApp();
    const res = await app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'nope' }),
    });
    expect(res.status).toBe(401);
  });

  it('logs in, reaches protected routes, rejects a forged cookie', async () => {
    const { app } = testApp();
    const cookie = await login(app);
    expect((await app.request('/api/settings', { headers: { cookie } })).status).toBe(200);
    expect((await app.request('/api/auth/me', { headers: { cookie } })).status).toBe(200);
    const forged = cookie.replace(/=.*/, '=admin%7C9999999999.fakesignature');
    expect((await app.request('/api/settings', { headers: { cookie: forged } })).status).toBe(401);
  });
});

describe('secrets API', () => {
  it('stores secrets encrypted and never returns the value', async () => {
    const { app, db } = testApp();
    const cookie = await login(app);

    const created = await app.request(
      '/api/secrets',
      jsonRequest(cookie, 'POST', { name: 'GITHUB_TOKEN', value: 'ghp_supersecret' }),
    );
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain('ghp_supersecret');
    const { id } = JSON.parse(createdText);

    const row = db.select().from(secrets).where(eq(secrets.id, id)).get()!;
    expect(row.encryptedValue).not.toContain('ghp_supersecret');

    const listText = await (await app.request('/api/secrets', { headers: { cookie } })).text();
    expect(listText).toContain('GITHUB_TOKEN');
    expect(listText).not.toContain('ghp_supersecret');
    expect(listText).not.toContain(row.encryptedValue);

    const updated = await app.request(
      `/api/secrets/${id}`,
      jsonRequest(cookie, 'PUT', { value: 'ghp_new' }),
    );
    expect(await updated.text()).not.toContain('ghp_new');

    expect((await app.request(`/api/secrets/${id}`, jsonRequest(cookie, 'DELETE'))).status).toBe(
      204,
    );
    expect(
      JSON.parse(await (await app.request('/api/secrets', { headers: { cookie } })).text()),
    ).toEqual([]);
  });

  it('validates secret names and rejects duplicates', async () => {
    const { app } = testApp();
    const cookie = await login(app);
    expect(
      (
        await app.request(
          '/api/secrets',
          jsonRequest(cookie, 'POST', { name: 'bad name', value: 'x' }),
        )
      ).status,
    ).toBe(400);
    await app.request('/api/secrets', jsonRequest(cookie, 'POST', { name: 'A', value: 'x' }));
    expect(
      (await app.request('/api/secrets', jsonRequest(cookie, 'POST', { name: 'A', value: 'y' })))
        .status,
    ).toBe(409);
  });
});

describe('settings API', () => {
  it('stores the LLM API key as a hidden secret and tests the connection', async () => {
    let seen: unknown;
    const { app } = testApp({
      testConnection: async (conn) => {
        seen = conn;
        return 'Hello there!';
      },
    });
    const cookie = await login(app);
    const res = await app.request(
      '/api/settings/llm',
      jsonRequest(cookie, 'PUT', {
        baseUrl: 'https://api.mistral.ai/v1',
        model: 'mistral-small-latest',
        inputPricePerMillion: 0.1,
        outputPricePerMillion: 0.3,
        apiKey: 'sk-test-key',
      }),
    );
    const text = await res.text();
    expect(text).not.toContain('sk-test-key');
    expect(JSON.parse(text).hasApiKey).toBe(true);

    // The system secret is not listed with the user secrets.
    expect(
      JSON.parse(await (await app.request('/api/secrets', { headers: { cookie } })).text()),
    ).toEqual([]);

    const test = await (
      await app.request('/api/settings/llm/test', jsonRequest(cookie, 'POST', {}))
    ).json();
    expect(test).toEqual({ ok: true, reply: 'Hello there!' });
    expect(seen).toEqual({
      baseUrl: 'https://api.mistral.ai/v1',
      model: 'mistral-small-latest',
      apiKey: 'sk-test-key',
    });
  });
});

describe('web search settings', () => {
  it('defaults to the keyless ring, and keeps an own provider that already has a key', async () => {
    const { app, services } = testApp();
    const cookie = await login(app);
    const get = async () =>
      (await (await app.request('/api/settings', { headers: { cookie } })).json()).webSearch;
    expect(await get()).toEqual({ keyless: true, provider: 'tavily', hasApiKey: false });
    expect(services.settings.webSearchConnection()).toEqual({ mode: 'keyless' });

    // An installation from before the ring: provider and key stored, `keyless` never set.
    services.secrets.setSystem('system:web_search_api_key', 'tvly-old');
    expect((await get()).keyless).toBe(false);
    expect(services.settings.webSearchConnection()).toEqual({
      mode: 'provider',
      provider: 'tavily',
      apiKey: 'tvly-old',
    });

    // Turning the ring on keeps the key for later.
    const res = await app.request(
      '/api/settings/web-search',
      jsonRequest(cookie, 'PUT', { keyless: true, provider: 'brave' }),
    );
    const text = await res.text();
    expect(text).not.toContain('tvly-old');
    expect(JSON.parse(text)).toEqual({ keyless: true, provider: 'brave', hasApiKey: true });
    expect(services.settings.webSearchConnection()).toEqual({ mode: 'keyless' });
  });
});

describe('login throttling', () => {
  it('cannot be bypassed with X-Forwarded-For', async () => {
    const { app } = testApp();
    const attempt = (ip: string) =>
      app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ username: 'admin', password: 'wrong' }),
      });
    for (let i = 0; i < 5; i++) await attempt(`10.0.0.${i}`);
    // A new "address" in the header does not reset the limit.
    expect((await attempt('10.0.0.99')).status).toBe(429);
  });
});
