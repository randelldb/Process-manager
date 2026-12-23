import { readdir, readFile } from 'node:fs/promises'
import type { Pool } from 'pg'
import { inTransaction } from './db.ts'

const FOLDER = new URL('../migrations/', import.meta.url)

/** Brings the database up to date. Safe to call from several processes at once. */
export async function migrate(pool: Pool): Promise<void> {
  const names = (await readdir(FOLDER)).filter((name) => name.endsWith('.sql')).sort()
  await inTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('process-manager migrations'))")
    await client.query('CREATE TABLE IF NOT EXISTS migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    const applied = new Set((await client.query<{ name: string }>('SELECT name FROM migration')).rows.map((row) => row.name))
    for (const name of names) {
      if (applied.has(name)) continue
      await client.query(await readFile(new URL(name, FOLDER), 'utf8'))
      await client.query('INSERT INTO migration (name) VALUES ($1)', [name])
    }
  })
}
