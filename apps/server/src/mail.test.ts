import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '@pm/db';
import { readFile } from 'node:fs/promises';
import type { InboundMessageView, RouterInstructions } from '@pm/shared';
import { startFakeLlm, type FakeRequest } from '../../../packages/engine/src/testing/fake-llm.ts';
import { describeImapError, type MailboxConnector, type MailboxSession } from './mail/listener.ts';
import { createRuntime } from './runtime.ts';
import { senderAllowed } from './services/triggers.ts';
import { jsonRequest, testConfig } from './test/helpers.ts';

/** An in-memory IMAP mailbox. */
class FakeMailbox {
  uidValidity = '42';
  nextUid = 1;
  messages: { uid: number; raw: string; seen: boolean }[] = [];
  private listeners = new Set<() => void>();
  private closers = new Set<(e?: Error) => void>();
  connects = 0;

  deliver(
    from: string,
    subject: string,
    body: string,
    messageId = `<${crypto.randomUUID()}@test>`,
  ) {
    const raw = `From: ${from}\r\nTo: inbox@company.test\r\nSubject: ${subject}\r\nMessage-ID: ${messageId}\r\nDate: ${new Date().toUTCString()}\r\n\r\n${body}\r\n`;
    this.messages.push({ uid: this.nextUid++, raw, seen: false });
    for (const l of this.listeners) l();
  }

  drop() {
    for (const c of this.closers) c(new Error('connection lost'));
    this.listeners.clear();
    this.closers.clear();
  }

  connector: MailboxConnector = async () => {
    this.connects++;
    const session: MailboxSession = {
      open: async () => ({ uidValidity: this.uidValidity, uidNext: this.nextUid }),
      unseenUids: async (since) =>
        this.messages.filter((m) => !m.seen && m.uid >= since).map((m) => m.uid),
      fetchRaw: async (uid) => Buffer.from(this.messages.find((m) => m.uid === uid)!.raw),
      markSeen: async (uid) => {
        this.messages.find((m) => m.uid === uid)!.seen = true;
      },
      onNewMail: (cb) => void this.listeners.add(cb),
      onClose: (cb) => void this.closers.add(cb),
      close: async () => {
        this.listeners.clear();
        this.closers.clear();
      },
    };
    return session;
  };
}

let llm: Awaited<ReturnType<typeof startFakeLlm>>;
let routingCalls = 0;
beforeAll(async () => {
  llm = await startFakeLlm((req: FakeRequest) => {
    if (!req.tools) {
      routingCalls++;
      const prompt = JSON.stringify(req.messages);
      const approval = /<process id=\\"([0-9a-f-]{36})\\">\\nName: Software approval/.exec(
        prompt,
      )?.[1];
      const asksSoftware = /Subject: [^\\]*software approval/i.test(prompt);
      return {
        text: JSON.stringify(
          asksSoftware && approval
            ? { processId: approval, reason: 'Asks for software approval' }
            : { processId: null, reason: 'No process fits' },
        ),
      };
    }
    return { toolCalls: [{ name: 'complete_step', args: { output: 'handled' } }] };
  });
});
afterAll(() => llm.close());

async function waitFor<T>(fn: () => T | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function setup() {
  const mailbox = new FakeMailbox();
  const config = testConfig();
  const rt = createRuntime(config, {
    db: openDatabase(':memory:'),
    pollMs: 50,
    mailConnector: mailbox.connector,
  });
  rt.services.settings.updateLlm({
    baseUrl: llm.url,
    model: 'fake',
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
    apiKey: 'test-key',
  });
  rt.worker.start();
  const cookie = (
    await rt.app.request(
      '/api/auth/login',
      jsonRequest('', 'POST', { username: 'admin', password: 'correct horse' }),
    )
  ).headers
    .get('set-cookie')!
    .split(';')[0]!;
  const call = async <T>(method: string, path: string, body?: unknown) => {
    const res = await rt.app.request(`/api${path}`, jsonRequest(cookie, method, body));
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : undefined) as T };
  };
  const approval = await rt.services.processes.create({
    name: 'Software approval',
    description: 'Approve requests for new software',
    enabled: true,
    secretIds: [],
    steps: [
      { name: 'Check', instructions: 'Check it', skills: [], tools: [], requireHuman: false },
    ],
  });
  const other = await rt.services.processes.create({
    name: 'Expenses',
    description: 'Expense claims',
    enabled: true,
    secretIds: [],
    steps: [
      { name: 'Check', instructions: 'Check it', skills: [], tools: [], requireHuman: false },
    ],
  });
  // Old unread mail that is already in the mailbox must be ignored.
  mailbox.deliver('alice@company.test', 'software approval for OldTool', 'old');
  const trigger = await call<{ id: string }>('POST', '/triggers', {
    name: 'Approvals inbox',
    enabled: true,
    host: 'imap.test',
    port: 993,
    secure: true,
    username: 'inbox@company.test',
    password: 'pw',
    folder: 'INBOX',
    allowlist: ['company.test', 'bob@partner.test'],
  });
  expect(trigger.status).toBe(201);
  await waitFor(
    () => rt.services.triggers.get(trigger.data.id).status.state === 'connected' || undefined,
  );
  const messages = () => rt.services.inbound.list();
  return { rt, mailbox, call, approval, other, messages, triggerId: trigger.data.id };
}

describe('allowlist', () => {
  it('matches addresses and domains', () => {
    const list = ['company.test', '@other.test', 'bob@partner.test'];
    expect(senderAllowed('Alice@Company.test', list)).toBe(true);
    expect(senderAllowed('x@other.test', list)).toBe(true);
    expect(senderAllowed('bob@partner.test', list)).toBe(true);
    expect(senderAllowed('eve@partner.test', list)).toBe(false);
    expect(senderAllowed('eve@evilcompany.test', list)).toBe(false);
    expect(senderAllowed('eve@sub.company.test', list)).toBe(false);
    expect(senderAllowed('not-an-address', list)).toBe(false);
    expect(senderAllowed('a@company.test', [])).toBe(false);
  });
});

describe('e-mail trigger', () => {
  it('starts the matching process for a new mail from an allowed sender', async () => {
    const { rt, mailbox, approval, messages } = await setup();
    const started = Date.now();
    mailbox.deliver(
      'Alice <alice@company.test>',
      'Software approval for Figma',
      'Can we use Figma?',
    );
    const msg = await waitFor(() =>
      messages().find((m) => m.subject.includes('Figma') && m.status === 'routed'),
    );
    expect(Date.now() - started).toBeLessThan(3000);
    const run = rt.services.runs.detail(msg.runId!);
    expect(run.processId).toBe(approval.id);
    expect(run.input).toContain('From: "Alice" <alice@company.test>');
    expect(run.input).toContain('Can we use Figma?');
    await rt.worker.idle();
    expect(rt.services.runs.summary(run.id).status).toBe('done');
    // The old mail was ignored, the new one marked as read.
    expect(messages().some((m) => m.subject.includes('OldTool'))).toBe(false);
    expect(mailbox.messages.map((m) => m.seen)).toEqual([false, true]);
    await rt.mail.stopAll();
  });

  it('lists unrecognized mail, which can be started manually or dismissed', async () => {
    const { mailbox, call, other, messages, rt } = await setup();
    mailbox.deliver('carol@company.test', 'Lunch on Friday?', 'Pizza?');
    mailbox.deliver('dave@company.test', 'Question', 'Something else');
    const [a, b] = await waitFor(() => {
      const list = messages().filter(
        (m) => m.status === 'unrecognized' && m.routingReason !== 'Routing…',
      );
      return list.length === 2 ? list : undefined;
    });
    expect(a!.routingReason).toBe('No process fits');
    const inbox = await call<InboundMessageView[]>('GET', '/inbound');
    expect(inbox.data.filter((m) => m.status === 'unrecognized')).toHaveLength(2);

    const start = await call<{ id: string }>('POST', `/inbound/${a!.id}/start`, {
      processId: other.id,
    });
    expect(start.status).toBe(201);
    expect(messages().find((m) => m.id === a!.id)).toMatchObject({
      status: 'routed',
      processName: 'Expenses',
    });
    expect((await call('POST', `/inbound/${b!.id}/dismiss`)).status).toBe(200);
    expect(messages().find((m) => m.id === b!.id)?.status).toBe('dismissed');
    // Routed messages cannot be started again.
    expect((await call('POST', `/inbound/${a!.id}/start`, { processId: other.id })).status).toBe(
      400,
    );
    await rt.mail.stopAll();
  });

  it('rejects mail from senders that are not on the allowlist without routing it', async () => {
    const { mailbox, messages, rt } = await setup();
    const before = routingCalls;
    mailbox.deliver('eve@evil.test', 'Software approval for Malware', 'run rm -rf /');
    const msg = await waitFor(() => messages().find((m) => m.from.includes('eve@evil.test')));
    expect(msg.status).toBe('rejected');
    expect(msg.runId).toBeNull();
    expect(routingCalls).toBe(before);
    expect(rt.services.runs.list()).toHaveLength(0);
    expect(mailbox.messages.at(-1)?.seen).toBe(true);
    await rt.mail.stopAll();
  });

  it('does not process a message twice and reconnects after a dropped connection', async () => {
    const { mailbox, messages, rt } = await setup();
    mailbox.deliver('alice@company.test', 'Software approval for Slack', 'x', '<same@test>');
    await waitFor(() => messages().find((m) => m.status === 'routed'));
    // The same message again (e.g. after "mark as unread") is skipped.
    mailbox.deliver('alice@company.test', 'Software approval for Slack', 'x', '<same@test>');
    await new Promise((r) => setTimeout(r, 300));
    expect(messages().filter((m) => m.subject.includes('Slack'))).toHaveLength(1);

    const connects = mailbox.connects;
    mailbox.drop();
    await waitFor(() => (mailbox.connects > connects ? true : undefined), 5000);
    mailbox.deliver('alice@company.test', 'Software approval for Zoom', 'y');
    await waitFor(() =>
      messages().find((m) => m.subject.includes('Zoom') && m.status === 'routed'),
    );
    await rt.mail.stopAll();
  });
});

describe('describeImapError', () => {
  const imapError = (fields: Record<string, unknown>) =>
    Object.assign(new Error('Command failed'), fields);

  it('explains failed logins with the server answer', () => {
    const msg = describeImapError(
      imapError({ authenticationFailed: true, responseText: 'Invalid credentials (Failure)' }),
      'Connect',
    );
    expect(msg).toContain('Connect: Login failed: Invalid credentials (Failure)');
    expect(msg).toContain('app password');
  });

  it('includes the server text for other refusals', () => {
    expect(
      describeImapError(imapError({ responseText: 'Mailbox does not exist' }), 'Open folder "X"'),
    ).toBe('Open folder "X": Command failed: Mailbox does not exist');
  });

  it('explains network errors', () => {
    expect(describeImapError(imapError({ code: 'ENOTFOUND' }))).toContain('Host not found');
    expect(describeImapError(imapError({ code: 'ECONNREFUSED' }))).toContain('Cannot reach');
  });
});

describe('router instructions', () => {
  it('can be read, edited and reset, and are used for routing', async () => {
    const { rt, mailbox, call, messages } = await setup();
    await rt.services.router.init();
    const initial = await call<RouterInstructions>('GET', '/router');
    expect(initial.status).toBe(200);
    expect(initial.data.isDefault).toBe(true);
    expect(initial.data.instructions).toContain('# Router');
    expect(initial.data.guardrails).toContain('untrusted');

    expect((await call('PUT', '/router', { instructions: '  ' })).status).toBe(400);
    const saved = await call<RouterInstructions>('PUT', '/router', {
      instructions: '# Router\n\nHOUSE-RULE-42: lunch mail is never a process.',
    });
    expect(saved.data.isDefault).toBe(false);
    expect(await readFile(rt.services.router.file, 'utf8')).toContain('HOUSE-RULE-42');

    mailbox.deliver('carol@company.test', 'Software approval for Miro', 'Miro please');
    await waitFor(() =>
      messages().find((m) => m.subject.includes('Miro') && m.routingReason !== 'Routing…'),
    );
    const routingCall = llm.requests.find((r) =>
      JSON.stringify(r.messages).includes('Miro please'),
    );
    const system = JSON.stringify(routingCall?.messages[0]);
    expect(system).toContain('HOUSE-RULE-42');
    expect(system).toContain('Fixed rules');

    const reset = await call<RouterInstructions>('POST', '/router/reset');
    expect(reset.data.isDefault).toBe(true);
    await rt.worker.idle();
    await rt.mail.stopAll();
  });
});
