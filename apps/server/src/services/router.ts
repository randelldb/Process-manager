import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_ROUTER_INSTRUCTIONS, ROUTER_GUARDRAILS } from '@pm/engine';
import type { RouterInstructions } from '@pm/shared';

/** Compares instructions ignoring whitespace and line wrapping. */
const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();
const isDefaultText = (text: string) => normalize(text) === normalize(DEFAULT_ROUTER_INSTRUCTIONS);

/**
 * The router's instructions, stored as a markdown file (`/data/router/ROUTER.md`) so they can be
 * read, edited, backed up and versioned like skills. The file is created with the default on
 * first use; a missing or empty file falls back to the default.
 */
export class RouterService {
  readonly file: string;

  constructor(private readonly dir: string) {
    this.file = join(dir, 'ROUTER.md');
  }

  /**
   * Creates ROUTER.md with the default instructions when it does not exist yet. A file that still
   * holds the default (only laid out differently) is rewritten with the current default text.
   */
  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const current = await readFile(this.file, 'utf8').catch(() => undefined);
    if (current === undefined) {
      await writeFile(this.file, DEFAULT_ROUTER_INSTRUCTIONS, { flag: 'wx' });
    } else if (current !== DEFAULT_ROUTER_INSTRUCTIONS && isDefaultText(current)) {
      await this.update(DEFAULT_ROUTER_INSTRUCTIONS);
    }
  }

  /** The instructions the router uses now. */
  async instructions(): Promise<string> {
    const text = await readFile(this.file, 'utf8').catch(() => '');
    return text.trim() ? text : DEFAULT_ROUTER_INSTRUCTIONS;
  }

  async get(): Promise<RouterInstructions> {
    const instructions = await this.instructions();
    return {
      instructions,
      guardrails: ROUTER_GUARDRAILS,
      isDefault: isDefaultText(instructions),
      path: this.file,
    };
  }

  async update(instructions: string): Promise<RouterInstructions> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, instructions.endsWith('\n') ? instructions : `${instructions}\n`);
    await rename(tmp, this.file);
    return this.get();
  }

  reset(): Promise<RouterInstructions> {
    return this.update(DEFAULT_ROUTER_INSTRUCTIONS);
  }
}
