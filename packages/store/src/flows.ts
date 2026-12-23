import type { Pool } from 'pg'
import { checkFlow } from '@process-manager/engine'
import { checksum, emptyCatalog, validateFlow, type Catalog, type Flow, type FlowFiles, type Problem } from '@process-manager/flow'
import { audit, inTransaction, jsonb } from './db.ts'

export type Publication = { ok: true; version: number } | { ok: false; problems: Problem[] }

export class FlowStore {
  readonly #pool: Pool
  /** Published versions never change, so they can be kept in memory. */
  readonly #cache = new Map<string, Flow>()

  constructor(pool: Pool) {
    this.#pool = pool
  }

  /** Publishes a new version. New runs use it, and runs that already started keep their own version. */
  async publish(files: FlowFiles, person: string, catalog: Catalog = emptyCatalog): Promise<Publication> {
    const check = await checkFlow(files, catalog)
    if (!check.ok) return check
    const { key, name } = check.flow.definition
    const version = await inTransaction(this.#pool, async (client) => {
      // The row lock makes two people who publish at the same moment get two versions.
      const { rows } = await client.query<{ current_version: number }>(
        `INSERT INTO flow (key, name, current_version) VALUES ($1, $2, 1)
         ON CONFLICT (key) DO UPDATE SET name = excluded.name, current_version = flow.current_version + 1
         RETURNING current_version`, [key, name])
      const next = rows[0]!.current_version
      await client.query(
        'INSERT INTO flow_version (flow_key, version, files, checksum, published_by) VALUES ($1, $2, $3, $4, $5)',
        [key, next, jsonb(files), checksum(files), person])
      await audit(client, person, 'flow.publish', `${key}@${next}`)
      return next
    })
    return { ok: true, version }
  }

  async currentVersion(key: string): Promise<number> {
    const { rows } = await this.#pool.query<{ current_version: number }>('SELECT current_version FROM flow WHERE key = $1', [key])
    if (!rows[0]) throw new Error(`There is no flow "${key}"`)
    return rows[0].current_version
  }

  async load(key: string, version: number): Promise<Flow> {
    const id = `${key}@${version}`
    const cached = this.#cache.get(id)
    if (cached) return cached
    const { rows } = await this.#pool.query<{ files: FlowFiles; checksum: string }>(
      'SELECT files, checksum FROM flow_version WHERE flow_key = $1 AND version = $2', [key, version])
    if (!rows[0]) throw new Error(`There is no flow version ${id}`)
    const { files } = rows[0]
    if (checksum(files) !== rows[0].checksum) throw new Error(`The files of ${id} do not match their checksum`)
    // The catalog was checked on publication. A connection that is gone since then fails at its own step.
    const everything = { has: () => true } as unknown as ReadonlySet<string>
    const validation = validateFlow(files, {
      actions: everything, tools: everything, secrets: everything, connections: everything,
    })
    if (!validation.ok) throw new Error(`${id} cannot be read: ${JSON.stringify(validation.problems)}`)
    if (this.#cache.size >= 200) this.#cache.clear()
    this.#cache.set(id, validation.flow)
    return validation.flow
  }
}
