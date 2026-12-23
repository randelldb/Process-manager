import { eq } from 'drizzle-orm';
import { type Db, triggers } from '@pm/db';
import type { EmailTrigger, EmailTriggerInput, TriggerConnectionState } from '@pm/shared';
import { badRequest, notFound } from './errors.ts';
import type { SecretsService } from './secrets.ts';

/** What is stored in triggers.config for e-mail triggers. */
export type EmailTriggerConfig = Omit<EmailTriggerInput, 'name' | 'enabled' | 'password'> & {
  /** Mailbox position at the moment the trigger first connected: older mail is ignored. */
  state?: { uidValidity: string; sinceUid: number };
};

export type EmailTriggerRecord = {
  id: string;
  name: string;
  enabled: boolean;
  config: EmailTriggerConfig;
  createdAt: string;
  updatedAt: string;
};

const passwordSecret = (id: string) => `system:trigger:${id}:password`;

export class TriggersService {
  constructor(
    private readonly db: Db,
    private readonly secrets: SecretsService,
    /** Live connection state per trigger id (filled by the mail manager). */
    private readonly status: (id: string) => TriggerConnectionState,
  ) {}

  private toView(r: EmailTriggerRecord): EmailTrigger {
    const { state: _state, ...config } = r.config;
    return {
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      ...config,
      hasPassword: this.secrets.hasSystem(passwordSecret(r.id)),
      status: r.enabled ? this.status(r.id) : { state: 'disabled' },
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  records(): EmailTriggerRecord[] {
    return this.db
      .select()
      .from(triggers)
      .where(eq(triggers.type, 'email'))
      .all() as unknown as EmailTriggerRecord[];
  }

  record(id: string): EmailTriggerRecord {
    const row = this.db.select().from(triggers).where(eq(triggers.id, id)).get();
    if (!row) throw notFound('Trigger');
    return row as unknown as EmailTriggerRecord;
  }

  list(): EmailTrigger[] {
    return this.records().map((r) => this.toView(r));
  }

  get(id: string): EmailTrigger {
    return this.toView(this.record(id));
  }

  password(id: string): string | undefined {
    return this.secrets.revealSystem(passwordSecret(id));
  }

  create(input: EmailTriggerInput): EmailTrigger {
    if (!input.password) throw badRequest('A password is required');
    const { name, enabled, password, ...config } = input;
    const row = this.db
      .insert(triggers)
      .values({ type: 'email', name, enabled, config })
      .returning()
      .get();
    this.secrets.setSystem(passwordSecret(row.id), password);
    return this.get(row.id);
  }

  update(id: string, input: EmailTriggerInput): EmailTrigger {
    const current = this.record(id);
    const { name, enabled, password, ...config } = input;
    // A different mailbox means a new starting point.
    const sameMailbox =
      current.config.host === config.host &&
      current.config.username === config.username &&
      current.config.folder === config.folder;
    this.db
      .update(triggers)
      .set({
        name,
        enabled,
        config: {
          ...config,
          ...(sameMailbox && current.config.state ? { state: current.config.state } : {}),
        },
        updatedAt: new Date().toISOString(),
      })
      .where(eq(triggers.id, id))
      .run();
    if (password) this.secrets.setSystem(passwordSecret(id), password);
    return this.get(id);
  }

  saveState(id: string, state: EmailTriggerConfig['state']) {
    const current = this.record(id);
    this.db
      .update(triggers)
      .set({ config: { ...current.config, state } })
      .where(eq(triggers.id, id))
      .run();
  }

  delete(id: string) {
    const result = this.db.delete(triggers).where(eq(triggers.id, id)).run();
    if (result.changes === 0) throw notFound('Trigger');
    this.secrets.deleteSystem(passwordSecret(id));
  }
}

/** Matches a sender address against an allowlist of addresses and domains. */
export function senderAllowed(address: string, allowlist: string[]): boolean {
  const addr = address.trim().toLowerCase();
  const domain = addr.split('@')[1];
  if (!domain) return false;
  return allowlist.some((entry) => {
    const e = entry.trim().toLowerCase();
    if (e.includes('@') && !e.startsWith('@')) return e === addr;
    return domain === e.replace(/^@/, '');
  });
}
