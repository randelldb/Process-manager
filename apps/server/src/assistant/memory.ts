import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, normalize, relative, sep } from 'node:path';
import { sql } from 'drizzle-orm';
import type { Db } from '@pm/db';
import { badRequest, notFound } from '../services/errors.ts';

export const DEFAULT_MEMORY_INDEX = `# Memory index

Facts about this Process Manager installation that the assistant should always know. Keep this
file short (it is loaded into every chat). Put details in other files, e.g. conventions.md, and
list them here.

## Where things are
- Skills: /data/skills/<name>/SKILL.md (Agent Skills format: frontmatter with name and description,
  then markdown instructions). Shared by all processes.
- Scripts: /data/scripts/global/ (all processes) and /data/scripts/<process-id>/ (one process).
- Processes and their steps: in the database; change them with the process tools.
- Secrets: only names are visible. Link them to a process by name; they become environment variables.

## Other memory files
(none yet)
`;

const PATH = /^[a-z0-9][a-z0-9_-]*(\/[a-z0-9][a-z0-9_-]*)*\.md$/;
const INDEX_LIMIT = 6000;

/**
 * The assistant's long-term memory: markdown files in <dataDir>/memory, with an SQLite FTS5
 * index for search. The files are the source of truth.
 */
export class MemoryService {
  constructor(
    private readonly db: Db,
    private readonly dir: string,
  ) {}

  private resolve(path: string): string {
    const rel = normalize(path.trim()).split(sep).join('/');
    if (!PATH.test(rel))
      throw badRequest('Use a relative path like notes/conventions.md (lowercase, .md)');
    return join(this.dir, rel);
  }

  /** Creates index.md when missing and rebuilds the search index from the files. */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const index = join(this.dir, 'index.md');
    await readFile(index).catch(() => writeFile(index, DEFAULT_MEMORY_INDEX));
    this.db.run(sql`DELETE FROM memory_fts`);
    for (const path of await this.list()) {
      this.db.run(
        sql`INSERT INTO memory_fts (path, content) VALUES (${path}, ${await readFile(join(this.dir, path), 'utf8')})`,
      );
    }
  }

  async list(): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const full = join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else if (e.name.endsWith('.md')) out.push(relative(this.dir, full).split(sep).join('/'));
      }
    };
    await walk(this.dir);
    return out.sort();
  }

  async read(path: string): Promise<string> {
    return readFile(this.resolve(path), 'utf8').catch(() => {
      throw notFound(`Memory file ${path}`);
    });
  }

  async write(
    path: string,
    content: string,
    mode: 'replace' | 'append' = 'replace',
  ): Promise<string> {
    const file = this.resolve(path);
    const rel = relative(this.dir, file).split(sep).join('/');
    let next = content;
    if (mode === 'append') {
      const current = await readFile(file, 'utf8').catch(() => '');
      next = current ? `${current.replace(/\s*$/, '')}\n\n${content.trim()}\n` : content;
    }
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, next);
    this.db.run(sql`DELETE FROM memory_fts WHERE path = ${rel}`);
    this.db.run(sql`INSERT INTO memory_fts (path, content) VALUES (${rel}, ${next})`);
    return rel;
  }

  search(query: string, limit = 8): { path: string; snippet: string }[] {
    const terms = query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((t) => t.length > 1)
      .slice(0, 12);
    if (terms.length === 0) return [];
    const match = terms.map((t) => `"${t}"`).join(' OR ');
    return this.db.all<{ path: string; snippet: string }>(
      sql`SELECT path, snippet(memory_fts, 1, '**', '**', '…', 32) AS snippet FROM memory_fts WHERE memory_fts MATCH ${match} ORDER BY rank LIMIT ${limit}`,
    );
  }

  /** index.md, for the system prompt. */
  async index(): Promise<string> {
    const text = await readFile(join(this.dir, 'index.md'), 'utf8').catch(
      () => DEFAULT_MEMORY_INDEX,
    );
    return text.length > INDEX_LIMIT
      ? `${text.slice(0, INDEX_LIMIT)}\n[index.md is cut off here]`
      : text;
  }
}
