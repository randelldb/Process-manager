import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { describe, expect, it } from 'vitest';
import { openDatabase } from './index.ts';

const migrations = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

/** A database file migrated up to and including migration `upTo` (journal index). */
function databaseAt(upTo: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'pm-migrations-'));
  const folder = join(dir, 'migrations');
  cpSync(migrations, folder, { recursive: true });
  const journalFile = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter((e) => e.idx <= upTo);
  writeFileSync(journalFile, JSON.stringify(journal));
  const file = join(dir, 'app.sqlite');
  const sqlite = new Database(file);
  migrate(drizzle({ client: sqlite }), { migrationsFolder: folder });
  sqlite.close();
  return file;
}

/** Two processes: a sequential one, and one where B and C were "parallel" (old flag). */
function insertProcesses(sqlite: Database.Database, withParallelFlag: boolean) {
  sqlite.exec(`INSERT INTO processes (id, name, created_at, updated_at) VALUES
    ('seq', 'Sequential', 'x', 'x'), ('par', 'Parallel', 'x', 'x')`);
  const insert = sqlite.prepare(
    withParallelFlag
      ? `INSERT INTO steps (id, process_id, "order", name, parallel) VALUES (?, ?, ?, ?, ?)`
      : `INSERT INTO steps (id, process_id, "order", name) VALUES (?, ?, ?, ?)`,
  );
  const rows: [string, string, number, string, number][] = [
    ['s1', 'seq', 0, 'One', 0],
    ['s2', 'seq', 1, 'Two', 0],
    ['s3', 'seq', 2, 'Three', 0],
    ['a', 'par', 0, 'A', 0],
    ['b', 'par', 1, 'B', 0],
    ['c', 'par', 2, 'C', 1],
    ['d', 'par', 3, 'D', 0],
  ];
  for (const r of rows) insert.run(...(withParallelFlag ? r : r.slice(0, 4)));
}

function dependencies(file: string) {
  const db = openDatabase(file);
  const rows = db.$client
    .prepare(`SELECT id, depends_on FROM steps ORDER BY process_id, "order"`)
    .all() as { id: string; depends_on: string }[];
  const columns = (db.$client.prepare(`PRAGMA table_info(steps)`).all() as { name: string }[]).map(
    (c) => c.name,
  );
  db.$client.close();
  return {
    deps: Object.fromEntries(
      rows.map((r) => [r.id, (JSON.parse(r.depends_on) as string[]).sort()]),
    ),
    columns,
  };
}

describe('migrations', () => {
  it('migrate a fresh database', () => {
    const db = openDatabase(':memory:');
    const columns = (
      db.$client.prepare(`PRAGMA table_info(steps)`).all() as { name: string }[]
    ).map((c) => c.name);
    expect(columns).toContain('depends_on');
    expect(columns).not.toContain('parallel');
  });

  it('give steps of existing processes a dependency on the previous step', () => {
    // A database from before step dependencies (the last released version).
    const file = databaseAt(2);
    const sqlite = new Database(file);
    insertProcesses(sqlite, false);
    sqlite.close();

    const { deps } = dependencies(file);
    expect(deps).toEqual({ a: [], b: ['a'], c: ['b'], d: ['c'], s1: [], s2: ['s1'], s3: ['s2'] });
  });

  it('upgrade a database that already ran the earlier 0003 (parallel flag)', () => {
    // Such a database recorded that 0003 with the later timestamp it had back then.
    const file = databaseAt(2);
    const sqlite = new Database(file);
    sqlite.exec(
      readFileSync(join(migrations, '0003_parallel_steps.sql'), 'utf8').replaceAll(
        '--> statement-breakpoint',
        '',
      ),
    );
    sqlite.exec(
      `INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('earlier-0003', 1798235000000)`,
    );
    insertProcesses(sqlite, true);
    sqlite.close();

    const { deps, columns } = dependencies(file);
    // B and C ran at the same time: both after A, and D waits for both.
    expect(deps).toEqual({
      a: [],
      b: ['a'],
      c: ['a'],
      d: ['b', 'c'],
      s1: [],
      s2: ['s1'],
      s3: ['s2'],
    });
    expect(columns).not.toContain('parallel');
  });
});
