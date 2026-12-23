import { ImapFlow } from 'imapflow';
import type { TriggerConnectionState } from '@pm/shared';
import { logger } from '../logger.ts';
import type { EmailTriggerRecord, TriggersService } from '../services/triggers.ts';
import { type InboundService, parseMail } from './inbound.ts';

/** The few mailbox operations the listener needs; implemented with imapflow. */
export interface MailboxSession {
  open(folder: string): Promise<{ uidValidity: string; uidNext: number }>;
  unseenUids(sinceUid: number): Promise<number[]>;
  fetchRaw(uid: number): Promise<Buffer>;
  markSeen(uid: number): Promise<void>;
  onNewMail(cb: () => void): void;
  onClose(cb: (error?: Error) => void): void;
  close(): Promise<void>;
}

export type MailboxConnector = (
  trigger: EmailTriggerRecord,
  password: string,
) => Promise<MailboxSession>;

type ImapErrorFields = Error & {
  code?: string;
  responseText?: string;
  serverResponseCode?: string;
  authenticationFailed?: boolean;
  response?: string;
};

/**
 * imapflow reports most server refusals as a bare "Command failed"; the useful part (the server's
 * answer, or a network error code) is in extra fields. Turns that into a message a human can act
 * on. Never includes the password.
 */
export function describeImapError(err: unknown, stage?: string): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as ImapErrorFields;
  const server = (e.responseText ?? '').trim();
  let message: string;
  if (e.authenticationFailed) {
    message = `Login failed${server ? `: ${server}` : ''}. Check the username and password (many providers need an app password, and Microsoft 365 no longer allows password login over IMAP).`;
  } else if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') {
    message = `Host not found (${e.code}). Check the IMAP host.`;
  } else if (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'ECONNRESET') {
    message = `Cannot reach the server (${e.code}). Check host, port and TLS.`;
  } else if (server) {
    message = `${e.message}: ${server}`;
  } else if (e.code && !e.message.includes(e.code)) {
    message = `${e.message} (${e.code})`;
  } else {
    message = e.message;
  }
  if (e.serverResponseCode && !message.includes(e.serverResponseCode))
    message += ` [${e.serverResponseCode}]`;
  return stage ? `${stage}: ${message}` : message;
}

export const imapConnector: MailboxConnector = async (trigger, password) => {
  const client = new ImapFlow({
    host: trigger.config.host,
    port: trigger.config.port,
    secure: trigger.config.secure,
    auth: { user: trigger.config.username, pass: password },
    logger: false,
    // Go back to IDLE 1 s after each command (default 15 s), so new mail is seen within seconds.
    autoIdleDelay: 1000,
  });
  let lastError: Error | undefined;
  client.on('error', (err: Error) => {
    lastError = err;
    logger.warn({ triggerId: trigger.id, err: describeImapError(err) }, 'IMAP error');
  });
  try {
    await client.connect();
  } catch (err) {
    throw new Error(describeImapError(err, 'Connect'), { cause: err });
  }
  return {
    async open(folder) {
      const box = await client.mailboxOpen(folder).catch((err: unknown) => {
        throw new Error(describeImapError(err, `Open folder "${folder}"`), { cause: err });
      });
      return { uidValidity: String(box.uidValidity), uidNext: Number(box.uidNext) };
    },
    async unseenUids(sinceUid) {
      const uids = await client.search({ seen: false, uid: `${sinceUid}:*` }, { uid: true });
      // "n:*" also matches the highest UID when it is below n.
      return (uids || []).filter((u) => u >= sinceUid).sort((a, b) => a - b);
    },
    async fetchRaw(uid) {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg || !msg.source) throw new Error(`Message ${uid} not found`);
      return msg.source;
    },
    async markSeen(uid) {
      await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
    },
    onNewMail(cb) {
      client.on('exists', () => cb());
    },
    onClose(cb) {
      client.on('close', () => cb(lastError));
    },
    async close() {
      await client.logout().catch(() => client.close());
    },
  };
};

const POLL_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;

/**
 * Keeps one connection to a mailbox. New mail is noticed through IMAP IDLE (imapflow idles
 * automatically) and, as a fallback, a check every minute. Reconnects with back-off.
 */
export class EmailListener {
  status: TriggerConnectionState = { state: 'connecting' };
  private session?: MailboxSession;
  private stopped = false;
  private backoff = 1000;
  private checking?: Promise<void>;
  private again = false;
  private poll?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;

  constructor(
    private readonly triggerId: string,
    private readonly deps: {
      triggers: TriggersService;
      inbound: InboundService;
      connector: MailboxConnector;
    },
  ) {}

  start() {
    void this.connect();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.poll);
    clearTimeout(this.reconnectTimer);
    await this.session?.close().catch(() => {});
    this.session = undefined;
  }

  private setStatus(state: TriggerConnectionState['state'], error?: string) {
    this.status = { state, ...(error ? { error } : {}), since: new Date().toISOString() };
  }

  private async connect() {
    if (this.stopped) return;
    this.setStatus('connecting');
    try {
      const trigger = this.deps.triggers.record(this.triggerId);
      const password = this.deps.triggers.password(this.triggerId);
      if (!password) throw new Error('No password stored');
      const session = await this.deps.connector(trigger, password);
      if (this.stopped) {
        await session.close();
        return;
      }
      this.session = session;
      session.onClose((err) => this.onClosed(err));
      const box = await session.open(trigger.config.folder);
      const state = trigger.config.state;
      if (!state || state.uidValidity !== box.uidValidity) {
        // First connection (or the mailbox was rebuilt): only mail from now on.
        this.deps.triggers.saveState(this.triggerId, {
          uidValidity: box.uidValidity,
          sinceUid: box.uidNext,
        });
      }
      session.onNewMail(() => void this.check());
      this.setStatus('connected');
      this.backoff = 1000;
      logger.info({ triggerId: this.triggerId }, 'Mailbox connected');
      clearInterval(this.poll);
      this.poll = setInterval(() => void this.check(), POLL_MS);
      await this.check();
    } catch (err) {
      this.onClosed(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private onClosed(err?: Error) {
    clearInterval(this.poll);
    this.session = undefined;
    if (this.stopped) return;
    this.setStatus('error', err?.message ?? 'Connection closed');
    logger.warn(
      { triggerId: this.triggerId, err: err?.message, retryInMs: this.backoff },
      'Mailbox disconnected',
    );
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  /** Processes new unseen messages. Calls during a check schedule one more check. */
  check(): Promise<void> {
    if (this.checking) {
      this.again = true;
      return this.checking;
    }
    this.checking = (async () => {
      do {
        this.again = false;
        await this.processNew().catch((err) =>
          logger.error({ triggerId: this.triggerId, err }, 'Mail check failed'),
        );
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }

  private async processNew() {
    const session = this.session;
    if (!session) return;
    const trigger = this.deps.triggers.record(this.triggerId);
    const since = trigger.config.state?.sinceUid ?? 1;
    for (const uid of await session.unseenUids(since)) {
      const mail = await parseMail(await session.fetchRaw(uid));
      await this.deps.inbound.receive(this.triggerId, trigger.config.allowlist, mail);
      await session.markSeen(uid);
      const state = this.deps.triggers.record(this.triggerId).config.state;
      if (state)
        this.deps.triggers.saveState(this.triggerId, {
          ...state,
          sinceUid: Math.max(state.sinceUid, uid + 1),
        });
    }
  }
}

/** Runs one listener per enabled e-mail trigger. */
export class MailManager {
  private listeners = new Map<string, EmailListener>();

  constructor(
    private readonly deps: {
      triggers: () => TriggersService;
      inbound: () => InboundService;
      connector: MailboxConnector;
    },
  ) {}

  status(id: string): TriggerConnectionState {
    return this.listeners.get(id)?.status ?? { state: 'connecting' };
  }

  listener(id: string) {
    return this.listeners.get(id);
  }

  /** (Re)starts listeners so they match the stored triggers. */
  async reload() {
    await this.stopAll();
    for (const t of this.deps.triggers().records()) {
      if (!t.enabled) continue;
      const listener = new EmailListener(t.id, {
        triggers: this.deps.triggers(),
        inbound: this.deps.inbound(),
        connector: this.deps.connector,
      });
      this.listeners.set(t.id, listener);
      listener.start();
    }
  }

  async stopAll() {
    await Promise.all([...this.listeners.values()].map((l) => l.stop()));
    this.listeners.clear();
  }
}
