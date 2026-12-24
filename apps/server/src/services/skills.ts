import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseDocument, stringify } from 'yaml';
import {
  skillNameSchema,
  type Skill,
  type SkillInput,
  type SkillSummary,
  type SkillUpdate,
} from '@pm/shared';
import { badRequest, conflict, notFound } from './errors.ts';

const SKILL_FILE = 'SKILL.md';

export type ParsedSkill = { frontmatter: Record<string, unknown>; body: string };

/** Splits a SKILL.md into its YAML frontmatter and markdown body. Throws on invalid input. */
export function parseSkillFile(text: string): ParsedSkill {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw new Error('SKILL.md must start with YAML frontmatter between --- lines');
  const doc = parseDocument(match[1]!);
  if (doc.errors.length) throw new Error(`Invalid frontmatter: ${doc.errors[0]!.message}`);
  const frontmatter = doc.toJS() as unknown;
  if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
    throw new Error('Frontmatter must be a YAML mapping');
  }
  return {
    frontmatter: frontmatter as Record<string, unknown>,
    body: match[2]!.replace(/^\r?\n/, ''),
  };
}

export function formatSkillFile(frontmatter: Record<string, unknown>, body: string): string {
  return `---\n${stringify(frontmatter, { lineWidth: 0 }).trimEnd()}\n---\n\n${body.trim()}\n`;
}

/**
 * Skills are folders in `<dataDir>/skills/<name>/` with a SKILL.md (Agent Skills format). The disk
 * is the source of truth: files added or edited by hand show up immediately.
 */
export class SkillsService {
  constructor(private readonly dir: string) {}

  private folder(name: string): string {
    if (!skillNameSchema.safeParse(name).success) throw badRequest(`Invalid skill name: ${name}`);
    return join(this.dir, name);
  }

  async list(): Promise<SkillSummary[]> {
    await mkdir(this.dir, { recursive: true });
    const entries = await readdir(this.dir, { withFileTypes: true });
    const skills: SkillSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const text = await readFile(join(this.dir, entry.name, SKILL_FILE), 'utf8').catch(
        () => undefined,
      );
      if (text === undefined) continue;
      skills.push(this.summarize(entry.name, text));
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  private summarize(dirName: string, text: string): SkillSummary {
    try {
      const { frontmatter } = parseSkillFile(text);
      const description =
        typeof frontmatter.description === 'string' ? frontmatter.description : '';
      const errors: string[] = [];
      if (frontmatter.name !== dirName) errors.push(`frontmatter name should be "${dirName}"`);
      if (!description) errors.push('description is missing');
      if (!skillNameSchema.safeParse(dirName).success)
        errors.push('folder name is not a valid skill name');
      return { name: dirName, description, ...(errors.length ? { error: errors.join('; ') } : {}) };
    } catch (err) {
      return { name: dirName, description: '', error: (err as Error).message };
    }
  }

  async get(name: string): Promise<Skill> {
    const folder = this.folder(name);
    const path = join(folder, SKILL_FILE);
    const text = await readFile(path, 'utf8').catch(() => {
      throw notFound(`Skill ${name}`);
    });
    const summary = this.summarize(name, text);
    let body = text;
    try {
      body = parseSkillFile(text).body;
    } catch {
      // Keep the raw text so it can be repaired in the editor.
    }
    return {
      ...summary,
      body,
      files: (await listFiles(folder)).filter((f) => f !== SKILL_FILE),
      updatedAt: (await stat(path)).mtime.toISOString(),
    };
  }

  /** Full SKILL.md text, as given to the agent. */
  async raw(name: string): Promise<string> {
    return readFile(join(this.folder(name), SKILL_FILE), 'utf8').catch(() => {
      throw notFound(`Skill ${name}`);
    });
  }

  async exists(name: string): Promise<boolean> {
    return stat(join(this.folder(name), SKILL_FILE)).then(
      () => true,
      () => false,
    );
  }

  async create(input: SkillInput): Promise<Skill> {
    if (await this.exists(input.name)) throw conflict(`A skill named ${input.name} already exists`);
    const folder = this.folder(input.name);
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, SKILL_FILE),
      formatSkillFile({ name: input.name, description: input.description }, input.body),
    );
    return this.get(input.name);
  }

  async update(name: string, input: SkillUpdate): Promise<Skill> {
    const path = join(this.folder(name), SKILL_FILE);
    const text = await readFile(path, 'utf8').catch(() => {
      throw notFound(`Skill ${name}`);
    });
    // Keep extra frontmatter fields (license, metadata, allowed-tools, ...) when they parse.
    let frontmatter: Record<string, unknown> = {};
    try {
      frontmatter = parseSkillFile(text).frontmatter;
    } catch {
      // Broken file: rewrite it from scratch.
    }
    await writeFile(
      path,
      formatSkillFile({ ...frontmatter, name, description: input.description }, input.body),
    );
    return this.get(name);
  }

  async delete(name: string): Promise<void> {
    if (!(await this.exists(name))) throw notFound(`Skill ${name}`);
    await rm(this.folder(name), { recursive: true, force: true });
  }
}

async function listFiles(root: string, dir = root): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(root, full)));
    else if (entry.isFile()) out.push(relative(root, full));
  }
  return out.sort();
}
