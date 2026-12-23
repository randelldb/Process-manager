import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { z } from 'zod';
import type { ToolId } from '@pm/shared';
import type { Sandbox } from '../sandbox.ts';

/** An error the agent can see and handle (bad path, non-existing file, HTTP 404, ...). */
export class ToolError extends Error {}

export type SkillSource = {
  list(): Promise<{ name: string; description: string }[]>;
  raw(name: string): Promise<string>;
};

export type WebSearchConnection = { provider: 'tavily' | 'brave'; apiKey: string };

export type ToolContext = {
  runId: string;
  processId: string;
  /** Secrets linked to the process, as environment variables. */
  env: Record<string, string>;
  sandbox: Sandbox;
  scriptsDir: string;
  skills: SkillSource;
  webSearch: () => WebSearchConnection | undefined;
  signal: AbortSignal;
};

export type ToolDef = {
  id: ToolId;
  description: string;
  input: z.ZodObject;
  /** Without `execute`, calling the tool ends the agent turn (used for ask_human). */
  execute?: (input: never, ctx: ToolContext) => Promise<unknown>;
};

const BASH_DEFAULT_TIMEOUT = 120;
const BASH_MAX_TIMEOUT = 600;
const MAX_OUTPUT = 64 * 1024;
const MAX_READ = 256 * 1024;
const MAX_PAGE_TEXT = 30_000;
const FSOP = fileURLToPath(new URL('../fsop.mjs', import.meta.url));

// ---------------------------------------------------------------------------
// Paths: workspace-relative, or read-only scripts under scripts/global/ and scripts/process/.
// ---------------------------------------------------------------------------

type ResolvedPath =
  { kind: 'workspace'; rel: string } | { kind: 'scripts'; abs: string; root: string };

export function resolveToolPath(
  path: string,
  ctx: Pick<ToolContext, 'scriptsDir' | 'processId'>,
): ResolvedPath {
  const cleaned = path.trim() === '' ? '.' : path.trim();
  if (isAbsolute(cleaned))
    throw new ToolError('Use a path relative to the workspace, e.g. notes/summary.md');
  const rel = normalize(cleaned);
  if (rel === '..' || rel.startsWith(`..${sep}`))
    throw new ToolError('Paths may not leave the workspace');
  const parts = rel.split(sep);
  if (parts[0] === 'scripts' && (parts[1] === 'global' || parts[1] === 'process')) {
    const root = join(ctx.scriptsDir, parts[1] === 'global' ? 'global' : ctx.processId);
    return { kind: 'scripts', root, abs: join(root, ...parts.slice(2)) };
  }
  return { kind: 'workspace', rel };
}

async function insideScripts(p: Extract<ResolvedPath, { kind: 'scripts' }>): Promise<string> {
  const real = await realpath(p.abs).catch(() => {
    throw new ToolError('No such file or directory');
  });
  const root = await realpath(p.root).catch(() => p.root);
  if (real !== root && !real.startsWith(root + sep))
    throw new ToolError('Paths may not leave the scripts folder');
  return real;
}

async function fsop(ctx: ToolContext, req: object, stdin?: string) {
  const result = await ctx.sandbox.exec({
    runId: ctx.runId,
    argv: [process.execPath, FSOP, JSON.stringify(req)],
    stdin,
    timeoutMs: 30_000,
    maxOutputBytes: MAX_READ * 2,
  });
  if (result.timedOut) throw new ToolError('File operation timed out');
  let parsed: { error?: string } & Record<string, unknown>;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`File operation failed: ${result.stderr.trim() || 'no output'}`);
  }
  if (parsed.error) throw new ToolError(parsed.error);
  return parsed;
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const bash: ToolDef = {
  id: 'bash',
  description:
    'Run a bash command in the run workspace (the working directory). Only the secrets of this ' +
    'process are available as environment variables. Returns exit code, stdout and stderr. ' +
    `Default time-out ${BASH_DEFAULT_TIMEOUT}s.`,
  input: z.object({
    command: z.string().min(1).describe('The bash command to run'),
    timeoutSeconds: z.number().int().positive().max(BASH_MAX_TIMEOUT).optional(),
  }),
  execute: async (input: { command: string; timeoutSeconds?: number }, ctx) => {
    const result = await ctx.sandbox.exec({
      runId: ctx.runId,
      argv: ['bash', '-c', input.command],
      env: ctx.env,
      timeoutMs: (input.timeoutSeconds ?? BASH_DEFAULT_TIMEOUT) * 1000,
      maxOutputBytes: MAX_OUTPUT,
    });
    return formatExec(result);
  },
};

function formatExec(result: Awaited<ReturnType<Sandbox['exec']>>) {
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(result.timedOut
      ? { timedOut: true, note: 'The command was killed after the time-out.' }
      : {}),
    ...(result.truncated
      ? { truncated: true, note: `Output was cut off at ${MAX_OUTPUT} bytes per stream.` }
      : {}),
  };
}

const readFileTool: ToolDef = {
  id: 'read_file',
  description:
    'Read a text file. Paths are relative to the run workspace; scripts can be read (not written) ' +
    'under scripts/global/<name> and scripts/process/<name>.',
  input: z.object({ path: z.string() }),
  execute: async (input: { path: string }, ctx) => {
    const p = resolveToolPath(input.path, ctx);
    if (p.kind === 'scripts') {
      const real = await insideScripts(p);
      if ((await stat(real)).isDirectory()) throw new ToolError(`${input.path} is a directory`);
      const content = await readFile(real, 'utf8');
      return {
        path: input.path,
        content: content.slice(0, MAX_READ),
        truncated: content.length > MAX_READ,
      };
    }
    const r = await fsop(ctx, { op: 'read', path: p.rel, maxBytes: MAX_READ });
    return { path: input.path, ...r };
  },
};

const writeFileTool: ToolDef = {
  id: 'write_file',
  description:
    'Write a text file in the run workspace (creates folders, overwrites existing files).',
  input: z.object({ path: z.string().min(1), content: z.string() }),
  execute: async (input: { path: string; content: string }, ctx) => {
    const p = resolveToolPath(input.path, ctx);
    if (p.kind === 'scripts') throw new ToolError('Scripts are read-only');
    if (p.rel === '.') throw new ToolError('Give a file name');
    const r = await fsop(ctx, { op: 'write', path: p.rel }, input.content);
    return { path: input.path, ...r };
  },
};

const listFilesTool: ToolDef = {
  id: 'list_files',
  description:
    'List files. Paths are relative to the workspace; use scripts/global or scripts/process to list scripts.',
  input: z.object({
    path: z.string().optional().describe('Folder, default the workspace root'),
    depth: z.number().int().min(1).max(5).optional(),
  }),
  execute: async (input: { path?: string; depth?: number }, ctx) => {
    const p = resolveToolPath(input.path ?? '.', ctx);
    if (p.kind === 'scripts') {
      const real = await insideScripts(p).catch(() => p.root);
      const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
      return {
        entries: entries.filter((e) => e.isFile()).map((e) => ({ path: e.name, type: 'file' })),
      };
    }
    return fsop(ctx, { op: 'list', path: p.rel, depth: input.depth ?? 2, limit: 500 });
  },
};

const INTERPRETERS: Record<string, string> = {
  '.py': 'python3',
  '.js': 'node',
  '.mjs': 'node',
  '.sh': 'bash',
  '.bash': 'bash',
};

const runScript: ToolDef = {
  id: 'run_script',
  description:
    'Run a script: scope "global" for scripts shared by all processes, "process" for scripts of ' +
    'this process. Runs in the workspace with the same sandbox as bash.',
  input: z.object({
    scope: z.enum(['global', 'process']),
    name: z.string().min(1),
    args: z.array(z.string()).optional(),
    timeoutSeconds: z.number().int().positive().max(BASH_MAX_TIMEOUT).optional(),
  }),
  execute: async (
    input: { scope: 'global' | 'process'; name: string; args?: string[]; timeoutSeconds?: number },
    ctx,
  ) => {
    const p = resolveToolPath(`scripts/${input.scope}/${input.name}`, ctx);
    if (p.kind !== 'scripts' || input.name.includes('/'))
      throw new ToolError('Invalid script name');
    const real = await insideScripts(p).catch(() => {
      throw new ToolError(`Script ${input.scope}/${input.name} does not exist`);
    });
    const interpreter = INTERPRETERS[extname(real).toLowerCase()];
    const result = await ctx.sandbox.exec({
      runId: ctx.runId,
      argv: interpreter
        ? [interpreter, real, ...(input.args ?? [])]
        : [real, ...(input.args ?? [])],
      env: ctx.env,
      timeoutMs: (input.timeoutSeconds ?? BASH_DEFAULT_TIMEOUT) * 1000,
      maxOutputBytes: MAX_OUTPUT,
    });
    return formatExec(result);
  },
};

const webSearch: ToolDef = {
  id: 'web_search',
  description: 'Search the web. Returns titles, URLs and snippets.',
  input: z.object({
    query: z.string().min(1),
    maxResults: z.number().int().min(1).max(20).optional(),
  }),
  execute: async (input: { query: string; maxResults?: number }, ctx) => {
    const conn = ctx.webSearch();
    if (!conn) throw new ToolError('Web search is not configured (Settings → Web search).');
    const max = input.maxResults ?? 8;
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)]);
    if (conn.provider === 'tavily') {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { authorization: `Bearer ${conn.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: input.query, max_results: max }),
        signal,
      });
      if (!res.ok)
        throw new ToolError(
          `Search failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`,
        );
      const data = (await res.json()) as {
        results?: { title: string; url: string; content: string }[];
      };
      return {
        results: (data.results ?? []).map((r) => ({
          title: r.title,
          url: r.url,
          snippet: r.content,
        })),
      };
    }
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', input.query);
    url.searchParams.set('count', String(max));
    const res = await fetch(url, {
      headers: { 'x-subscription-token': conn.apiKey, accept: 'application/json' },
      signal,
    });
    if (!res.ok)
      throw new ToolError(`Search failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as {
      web?: { results?: { title: string; url: string; description: string }[] };
    };
    return {
      results: (data.web?.results ?? []).map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.description.replace(/<\/?strong>/g, ''),
      })),
    };
  },
};

export async function fetchReadable(url: string, signal: AbortSignal) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ToolError('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new ToolError('Only http(s) URLs');
  const res = await fetch(parsed, {
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; ProcessManager/1.0)',
      accept: 'text/html,*/*;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  }).catch((err: Error) => {
    if (signal.aborted) throw err;
    throw new ToolError(`Fetch failed: ${err.message}`);
  });
  if (!res.ok) throw new ToolError(`Fetch failed: HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  const raw = (await res.text()).slice(0, 3_000_000);
  let title = '';
  let text = raw;
  if (type.includes('html') || /^\s*<(!doctype|html)/i.test(raw)) {
    const { document } = parseHTML(raw);
    title = document.title ?? '';
    const article = new Readability(
      document as unknown as ConstructorParameters<typeof Readability>[0],
    ).parse();
    text = article?.textContent ?? document.body?.textContent ?? '';
    title = article?.title || title;
  }
  text = text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    url: res.url,
    title,
    text: text.slice(0, MAX_PAGE_TEXT),
    ...(text.length > MAX_PAGE_TEXT ? { truncated: true } : {}),
  };
}

const fetchUrl: ToolDef = {
  id: 'fetch_url',
  description: 'Fetch a web page and return its readable text (title and main content).',
  input: z.object({ url: z.string().min(1) }),
  execute: async (input: { url: string }, ctx) => fetchReadable(input.url, ctx.signal),
};

const readSkill: ToolDef = {
  id: 'read_skill',
  description: 'Load the full instructions of a skill by name.',
  input: z.object({ name: z.string().min(1) }),
  execute: async (input: { name: string }, ctx) => {
    try {
      return { name: input.name, content: await ctx.skills.raw(input.name) };
    } catch {
      throw new ToolError(`Skill ${input.name} does not exist`);
    }
  },
};

/** No execute: calling it ends the agent turn; the run engine pauses the run for a human. */
const askHuman: ToolDef = {
  id: 'ask_human',
  description:
    'Ask the human a question when you cannot continue without their input. The run pauses ' +
    'until they answer; the answer is returned as the result of this call. Ask one clear question.',
  input: z.object({ question: z.string().min(1) }),
};

export const completeStep: ToolDef = {
  id: 'complete_step',
  description:
    'Call this when the current step is finished. `output` is the result of the step: complete, ' +
    'self-contained and useful for the next steps and for the human reading the run.',
  input: z.object({ output: z.string().min(1) }),
  execute: async () => ({ ok: true, note: 'Step completed.' }),
};

export const tools: Record<ToolId, ToolDef> = {
  bash,
  read_file: readFileTool,
  write_file: writeFileTool,
  list_files: listFilesTool,
  run_script: runScript,
  web_search: webSearch,
  fetch_url: fetchUrl,
  read_skill: readSkill,
  ask_human: askHuman,
  complete_step: completeStep,
};
