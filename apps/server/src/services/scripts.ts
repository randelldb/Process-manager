import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  scriptFileNameSchema,
  scriptScopeSchema,
  type Script,
  type ScriptInput,
  type ScriptScope,
  type ScriptSummary,
} from '@pm/shared';
import { badRequest, conflict, notFound } from './errors.ts';

/**
 * Scripts are plain files in `<dataDir>/scripts/global/` (available to every process) and
 * `<dataDir>/scripts/<process-id>/` (only for that process). Files are made executable.
 */
export class ScriptsService {
  constructor(
    private readonly dir: string,
    /** Resolves a process id to its name, for labels. */
    private readonly processName: (id: string) => string | undefined,
  ) {}

  scopeDir(scope: ScriptScope): string {
    if (!scriptScopeSchema.safeParse(scope).success)
      throw badRequest(`Invalid script scope: ${scope}`);
    return join(this.dir, scope);
  }

  path(scope: ScriptScope, name: string): string {
    if (!scriptFileNameSchema.safeParse(name).success)
      throw badRequest(`Invalid script name: ${name}`);
    return join(this.scopeDir(scope), name);
  }

  private label(scope: ScriptScope): string {
    return scope === 'global' ? 'Global' : (this.processName(scope) ?? 'Unknown process');
  }

  /** All scripts, or only those of the given scopes. */
  async list(scopes?: ScriptScope[]): Promise<ScriptSummary[]> {
    await mkdir(join(this.dir, 'global'), { recursive: true });
    const dirs =
      scopes ??
      (await readdir(this.dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && scriptScopeSchema.safeParse(e.name).success)
        .map((e) => e.name);
    const out: ScriptSummary[] = [];
    for (const scope of dirs) {
      const entries = await readdir(this.scopeDir(scope), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !scriptFileNameSchema.safeParse(entry.name).success) continue;
        const info = await stat(join(this.scopeDir(scope), entry.name));
        out.push({
          scope,
          scopeLabel: this.label(scope),
          name: entry.name,
          size: info.size,
          updatedAt: info.mtime.toISOString(),
        });
      }
    }
    return out.sort(
      (a, b) =>
        Number(b.scope === 'global') - Number(a.scope === 'global') ||
        a.scopeLabel.localeCompare(b.scopeLabel) ||
        a.name.localeCompare(b.name),
    );
  }

  async get(scope: ScriptScope, name: string): Promise<Script> {
    const path = this.path(scope, name);
    const [content, info] = await Promise.all([readFile(path, 'utf8'), stat(path)]).catch(() => {
      throw notFound(`Script ${name}`);
    });
    return {
      scope,
      scopeLabel: this.label(scope),
      name,
      size: info.size,
      updatedAt: info.mtime.toISOString(),
      content,
    };
  }

  async exists(scope: ScriptScope, name: string): Promise<boolean> {
    return stat(this.path(scope, name)).then(
      (s) => s.isFile(),
      () => false,
    );
  }

  async create(input: ScriptInput): Promise<Script> {
    if (input.scope !== 'global' && !this.processName(input.scope)) throw notFound('Process');
    if (await this.exists(input.scope, input.name)) {
      throw conflict(`A script named ${input.name} already exists in ${this.label(input.scope)}`);
    }
    await mkdir(this.scopeDir(input.scope), { recursive: true });
    await this.write(input.scope, input.name, input.content);
    return this.get(input.scope, input.name);
  }

  async update(scope: ScriptScope, name: string, content: string): Promise<Script> {
    if (!(await this.exists(scope, name))) throw notFound(`Script ${name}`);
    await this.write(scope, name, content);
    return this.get(scope, name);
  }

  private async write(scope: ScriptScope, name: string, content: string) {
    const path = this.path(scope, name);
    await writeFile(path, content);
    await chmod(path, 0o755);
  }

  async delete(scope: ScriptScope, name: string): Promise<void> {
    if (!(await this.exists(scope, name))) throw notFound(`Script ${name}`);
    await rm(this.path(scope, name));
  }

  /** Removes all scripts of a process (when the process is deleted). */
  async deleteScope(processId: string): Promise<void> {
    await rm(this.scopeDir(processId), { recursive: true, force: true });
  }
}
