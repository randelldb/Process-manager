import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ImapFlow } from 'imapflow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '@pm/db';
import { startFakeLlm } from '../../../packages/engine/src/testing/fake-llm.ts';
import { createRuntime } from './runtime.ts';
import { testConfig } from './test/helpers.ts';

/**
 * Against a real IMAP server (GreenMail). Run with:
 *   docker run -d --name pm-greenmail -p 3143:3143 -p 3025:3025 \
 *     -e GREENMAIL_OPTS='-Dgreenmail.setup.test.all -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=inbox:pw@company.test -Dgreenmail.users.login=email' \
 *     greenmail/standalone:2.1.3
 *   PM_IMAP_TESTS=1 pnpm vitest run apps/server/src/mail.imap.test.ts
 */
describe.skipIf(!process.env.PM_IMAP_TESTS)('e-mail trigger against a real IMAP server', () => {
  let llm: Awaited<ReturnType<typeof startFakeLlm>>;
  beforeAll(async () => {
    llm = await startFakeLlm((req) => {
      if (!req.tools) {
        const id = /<process id=\\"([0-9a-f-]{36})\\"/.exec(JSON.stringify(req.messages))?.[1];
        return { text: JSON.stringify({ processId: id ?? null, reason: 'It asks for this' }) };
      }
      return { toolCalls: [{ name: 'complete_step', args: { output: 'ok' } }] };
    });
  });
  afterAll(() => llm.close());

  function send(dir: string, from: string, subject: string) {
    const file = join(dir, `${crypto.randomUUID()}.eml`);
    writeFileSync(
      file,
      `From: ${from}\r\nTo: inbox@company.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@test>\r\n\r\nPlease handle ${subject}.\r\n`,
    );
    execFileSync('curl', [
      '-s',
      '--url',
      'smtp://127.0.0.1:3025',
      '--mail-from',
      from,
      '--mail-rcpt',
      'inbox@company.test',
      '-T',
      file,
    ]);
  }

  it('picks up new mail through IDLE, starts a run and marks the mail as read', async () => {
    const config = testConfig();
    // Mail that is already there before the trigger connects is left alone.
    send(config.dataDir, 'alice@company.test', `Old ${Date.now()}`);
    const rt = createRuntime(config, { db: openDatabase(':memory:'), pollMs: 50 });
    rt.services.settings.updateLlm({
      baseUrl: llm.url,
      model: 'f',
      inputPricePerMillion: 0,
      outputPricePerMillion: 0,
      apiKey: 'test-key',
    });
    rt.worker.start();
    await rt.services.processes.create({
      name: 'Software approval',
      description: 'Approve software',
      enabled: true,
      secretIds: [],
      steps: [{ name: 'Check', instructions: '', skills: [], tools: [], requireHuman: false }],
    });
    const trigger = rt.services.triggers.create({
      name: 'GreenMail',
      enabled: true,
      host: '127.0.0.1',
      port: 3143,
      secure: false,
      username: 'inbox@company.test',
      password: 'pw',
      folder: 'INBOX',
      allowlist: ['company.test'],
    });
    await rt.mail.reload();
    const until = Date.now() + 10_000;
    while (rt.services.triggers.get(trigger.id).status.state !== 'connected') {
      if (Date.now() > until)
        throw new Error(
          `not connected: ${JSON.stringify(rt.services.triggers.get(trigger.id).status)}`,
        );
      await new Promise((r) => setTimeout(r, 50));
    }

    const subject = `Software approval for Notion ${Date.now()}`;
    const sentAt = Date.now();
    send(config.dataDir, 'alice@company.test', subject);
    send(config.dataDir, 'mallory@elsewhere.test', `Rejected ${Date.now()}`);
    let routed;
    while (
      !(routed = rt.services.inbound
        .list()
        .find((m) => m.subject === subject && m.status === 'routed'))
    ) {
      if (Date.now() - sentAt > 10_000)
        throw new Error(
          `mail was not picked up: ${JSON.stringify(rt.services.inbound.list().map((m) => [m.subject, m.status, m.routingReason]))} ${JSON.stringify(rt.services.triggers.get(trigger.id).status)} ${JSON.stringify(rt.services.triggers.record(trigger.id).config.state)}`,
        );
      await new Promise((r) => setTimeout(r, 50));
    }
    const seconds = (Date.now() - sentAt) / 1000;
    await rt.worker.idle();
    expect(rt.services.runs.summary(routed.runId!).status).toBe('done');
    expect(rt.services.inbound.list().some((m) => m.subject.startsWith('Old '))).toBe(false);
    await new Promise((r) => setTimeout(r, 500));
    expect(rt.services.inbound.list().find((m) => m.from.includes('mallory'))?.status).toBe(
      'rejected',
    );
    await rt.mail.stopAll();

    // Check the \Seen flags with a separate client.
    const client = new ImapFlow({
      host: '127.0.0.1',
      port: 3143,
      secure: false,
      auth: { user: 'inbox@company.test', pass: 'pw' },
      logger: false,
    });
    await client.connect();
    await client.mailboxOpen('INBOX');
    const flags: Record<string, boolean> = {};
    for await (const m of client.fetch('1:*', { envelope: true, flags: true }))
      flags[m.envelope!.subject!] = m.flags!.has('\\Seen');
    await client.logout();
    expect(flags[subject]).toBe(true);
    console.log(`picked up in ${seconds.toFixed(2)}s`);
  }, 30_000);
});
