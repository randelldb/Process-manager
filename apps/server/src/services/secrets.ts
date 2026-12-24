import { and, eq, inArray } from 'drizzle-orm';
import { type Db, processSecrets, secrets } from '@pm/db';
import type { SecretSummary } from '@pm/shared';
import { decrypt, encrypt } from './crypto.ts';
import { conflict, notFound } from './errors.ts';

type SecretRow = typeof secrets.$inferSelect;

const toSummary = (row: SecretRow): SecretSummary => ({
  id: row.id,
  name: row.name,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/**
 * Stores secrets encrypted with AES-256-GCM. Plain values only leave this service through
 * `reveal*` methods, which are used internally (LLM calls, agent environments) and never by
 * an API route.
 */
export class SecretsService {
  constructor(
    private readonly db: Db,
    private readonly masterKey: Buffer,
  ) {}

  list(): SecretSummary[] {
    return this.db
      .select()
      .from(secrets)
      .where(eq(secrets.system, false))
      .orderBy(secrets.name)
      .all()
      .map(toSummary);
  }

  create(name: string, value: string, opts: { system?: boolean } = {}): SecretSummary {
    if (this.db.select({ id: secrets.id }).from(secrets).where(eq(secrets.name, name)).get()) {
      throw conflict(`A secret named ${name} already exists`);
    }
    const id = crypto.randomUUID();
    const row = this.db
      .insert(secrets)
      .values({
        id,
        name,
        system: opts.system ?? false,
        encryptedValue: encrypt(value, this.masterKey, id),
      })
      .returning()
      .get();
    return toSummary(row);
  }

  update(id: string, value: string): SecretSummary {
    const row = this.db
      .update(secrets)
      .set({
        encryptedValue: encrypt(value, this.masterKey, id),
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(secrets.id, id), eq(secrets.system, false)))
      .returning()
      .get();
    if (!row) throw notFound('Secret');
    return toSummary(row);
  }

  delete(id: string): void {
    const result = this.db
      .delete(secrets)
      .where(and(eq(secrets.id, id), eq(secrets.system, false)))
      .run();
    if (result.changes === 0) throw notFound('Secret');
  }

  /** Create or replace a system secret (hidden from the list, e.g. the LLM API key). */
  setSystem(name: string, value: string): void {
    const existing = this.db.select().from(secrets).where(eq(secrets.name, name)).get();
    if (existing) {
      this.db
        .update(secrets)
        .set({
          encryptedValue: encrypt(value, this.masterKey, existing.id),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(secrets.id, existing.id))
        .run();
    } else {
      this.create(name, value, { system: true });
    }
  }

  deleteSystem(name: string): void {
    this.db
      .delete(secrets)
      .where(and(eq(secrets.name, name), eq(secrets.system, true)))
      .run();
  }

  hasSystem(name: string): boolean {
    return !!this.db.select({ id: secrets.id }).from(secrets).where(eq(secrets.name, name)).get();
  }

  revealSystem(name: string): string | undefined {
    const row = this.db.select().from(secrets).where(eq(secrets.name, name)).get();
    return row ? decrypt(row.encryptedValue, this.masterKey, row.id) : undefined;
  }

  revealById(id: string): string | undefined {
    const row = this.db.select().from(secrets).where(eq(secrets.id, id)).get();
    return row ? decrypt(row.encryptedValue, this.masterKey, row.id) : undefined;
  }

  /** Decrypted `{ NAME: value }` map of the (non-system) secrets linked to a process. */
  envForProcess(processId: string): Record<string, string> {
    const links = this.db
      .select({ secretId: processSecrets.secretId })
      .from(processSecrets)
      .where(eq(processSecrets.processId, processId))
      .all();
    if (links.length === 0) return {};
    const rows = this.db
      .select()
      .from(secrets)
      .where(
        and(
          inArray(
            secrets.id,
            links.map((l) => l.secretId),
          ),
          eq(secrets.system, false),
        ),
      )
      .all();
    return Object.fromEntries(
      rows.map((r) => [r.name, decrypt(r.encryptedValue, this.masterKey, r.id)]),
    );
  }
}
