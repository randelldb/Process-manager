import type { Pool, PoolClient } from 'pg'

export async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch((failure: Error) => { broken = failure })
    throw error
  } finally {
    client.release(broken)
  }
}

/** The pg driver writes a JavaScript array as a PostgreSQL array, so JSON is always passed as text. */
export function jsonb(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value)
}

export async function audit(
  client: PoolClient, person: string, action: string, subject: string, details: object = {},
): Promise<void> {
  if (!person.trim()) throw new Error(`${action} needs the name of the person who does it`)
  await client.query(
    'INSERT INTO audit_event (person, action, subject, details) VALUES ($1, $2, $3, $4)',
    [person, action, subject, jsonb(details)])
}
