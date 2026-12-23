import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { runs } from '@pm/db';
import {
  startFakeLlm,
  type FakeReply,
  type FakeRequest,
} from '../../../packages/engine/src/testing/fake-llm.ts';
import type { RunDetail, RunEventView, ToolId } from '@pm/shared';
import { testRuntime } from './test/helpers.ts';

/** The step the model is working on, and how many tool results it has seen since. */
function stepState(req: FakeRequest) {
  let step = 0;
  let toolResults = 0;
  for (const m of req.messages) {
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    const match = m.role === 'user' ? /# Step (\d+) of/.exec(text) : null;
    if (match) {
      step = Number(match[1]);
      toolResults = 0;
    } else if (m.role === 'tool') toolResults++;
  }
  return { step, toolResults, last: req.messages.at(-1) };
}

let script: (req: FakeRequest) => FakeReply = () => ({ text: 'no script' });
let llm: Awaited<ReturnType<typeof startFakeLlm>>;
let site: Server;
let siteUrl: string;

beforeAll(async () => {
  llm = await startFakeLlm((req) => script(req));
  site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      '<html><head><title>Acme Notes</title></head><body><nav>menu</nav><article><h1>Acme Notes</h1>' +
        '<p>Acme Notes is a note taking app released under the MIT licence. It costs 5 euro per user per month and stores data in the EU.</p>'.repeat(
          3,
        ) +
        '</article></body></html>',
    );
  });
  await new Promise<void>((ok) => site.listen(0, '127.0.0.1', ok));
  siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/acme`;
});
afterAll(async () => {
  await llm.close();
  site.close();
});
afterEach(() => vi.unstubAllGlobals());

async function setup(limits = { maxToolCalls: 100, maxTokens: 1_000_000 }) {
  const rt = testRuntime();
  rt.services.settings.updateLlm({
    baseUrl: llm.url,
    model: 'fake',
    inputPricePerMillion: 1,
    outputPricePerMillion: 2,
    apiKey: 'test-key',
  });
  rt.services.settings.updateWebSearch({ keyless: false, provider: 'tavily', apiKey: 'tvly-test' });
  rt.services.settings.updateLimits(limits);
  rt.worker.start();
  return rt;
}

async function finished(rt: Awaited<ReturnType<typeof setup>>, runId: string): Promise<RunDetail> {
  await rt.worker.idle();
  return rt.services.runs.detail(runId);
}

const step = (name: string, tools: ToolId[], extra = {}) => ({
  name,
  instructions: `Instructions for ${name}`,
  skills: [],
  tools,
  requireHuman: false,
  ...extra,
});

describe('run engine', () => {
  it('runs a three-step process with web_search, fetch_url and write_file to done', async () => {
    // Stub only the Tavily API; everything else (the fake LLM, the local site) is real.
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://api.tavily.com/')) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer tvly-test');
        return Response.json({
          results: [{ title: 'Acme Notes', url: siteUrl, content: 'Note app' }],
        });
      }
      return realFetch(input, init);
    });

    script = (req) => {
      const { step: n, toolResults } = stepState(req);
      if (n === 1) {
        if (toolResults === 0)
          return { toolCalls: [{ name: 'web_search', args: { query: 'Acme Notes licence' } }] };
        return { toolCalls: [{ name: 'complete_step', args: { output: `Found ${siteUrl}` } }] };
      }
      if (n === 2) {
        if (toolResults === 0)
          return {
            text: 'Reading the page.',
            toolCalls: [{ name: 'fetch_url', args: { url: siteUrl } }],
          };
        return {
          toolCalls: [{ name: 'complete_step', args: { output: 'MIT licence, 5 euro, EU data' } }],
        };
      }
      if (toolResults === 0)
        return {
          toolCalls: [
            {
              name: 'write_file',
              args: { path: 'report/summary.md', content: '# Acme Notes\nMIT' },
            },
          ],
        };
      if (toolResults === 1)
        return { toolCalls: [{ name: 'read_file', args: { path: 'report/summary.md' } }] };
      return {
        toolCalls: [
          { name: 'complete_step', args: { output: 'Report written to report/summary.md' } },
        ],
      };
    };

    const rt = await setup();
    const proc = await rt.services.processes.create({
      name: 'Research software',
      description: 'Research a software package',
      enabled: true,
      secretIds: [],
      steps: [
        step('Search', ['web_search']),
        step('Read', ['fetch_url']),
        step('Report', ['write_file', 'read_file']),
      ],
    });
    const run = rt.services.runs.create(proc.id, 'Please research Acme Notes');
    const live: RunEventView[] = [];
    rt.bus.subscribe(run.id, (p) => p.kind === 'event' && live.push(p.event as RunEventView));

    const detail = await finished(rt, run.id);
    expect(detail.error).toBeNull();
    expect(detail.status).toBe('done');
    expect(detail.steps.map((s) => [s.name, s.status, s.output])).toEqual([
      ['Search', 'done', `Found ${siteUrl}`],
      ['Read', 'done', 'MIT licence, 5 euro, EU data'],
      ['Report', 'done', 'Report written to report/summary.md'],
    ]);
    expect(detail.toolCalls).toBe(7); // 3 complete_step + 4 tools
    expect(detail.inputTokens).toBeGreaterThan(0);
    expect(detail.cost).toBeCloseTo((detail.inputTokens * 1 + detail.outputTokens * 2) / 1e6);

    const events = rt.services.runs.events(run.id);
    // Events were pushed live as they were written (the first one before we subscribed).
    expect(live.length).toBeGreaterThan(20);
    expect(live.map((e) => e.id)).toEqual(
      events.slice(events.length - live.length).map((e) => e.id),
    );
    const results = events.filter((e) => e.type === 'tool_result');
    const fetched = results.find((e) => e.payload.toolName === 'fetch_url')!.payload.result as {
      title: string;
      text: string;
    };
    expect(fetched.title).toBe('Acme Notes');
    expect(fetched.text).toContain('MIT licence');
    expect(fetched.text).not.toContain('menu');
    const read = results.find((e) => e.payload.toolName === 'read_file')!.payload.result as {
      content: string;
    };
    expect(read.content).toBe('# Acme Notes\nMIT');

    // Each step only offered its own tools (plus read_skill and complete_step).
    const offered = llm.requests
      .filter((r) => r.messages.some((m) => String(m.content).includes('Please research')))
      .map((r) => r.tools?.map((t) => t.function.name).sort());
    expect(offered).toContainEqual(['complete_step', 'read_skill', 'web_search']);
    expect(offered).toContainEqual(['complete_step', 'fetch_url', 'read_skill']);
    // The e-mail input is marked as untrusted in the system prompt.
    expect(String(llm.requests.at(-1)?.messages[0]?.content)).toContain(
      '<email>\nPlease research Acme Notes\n</email>',
    );
  });

  it('passes only the linked secrets to bash, in a clean environment', async () => {
    const rt = await setup();
    const linked = rt.services.secrets.create('LINKED_TOKEN', 'linked-value');
    rt.services.secrets.create('OTHER_TOKEN', 'other-value');
    process.env.SERVER_ONLY_VALUE = 'server-env-value';
    let output = '';
    script = (req) => {
      const { toolResults, last } = stepState(req);
      if (toolResults === 0) return { toolCalls: [{ name: 'bash', args: { command: 'env' } }] };
      output = JSON.stringify(last?.content);
      return { toolCalls: [{ name: 'complete_step', args: { output: 'ok' } }] };
    };
    const proc = await rt.services.processes.create({
      name: 'Env',
      description: '',
      enabled: true,
      secretIds: [linked.id],
      steps: [step('Env', ['bash'])],
    });
    const run = rt.services.runs.create(proc.id, 'go');
    expect((await finished(rt, run.id)).status).toBe('done');
    delete process.env.SERVER_ONLY_VALUE;
    expect(output).toContain('LINKED_TOKEN=linked-value');
    expect(output).not.toContain('other-value');
    expect(output).not.toContain('server-env-value');
    expect(output).not.toContain('MASTER_KEY');
  });

  it('fails the run when the tool call limit is exceeded', async () => {
    const rt = await setup({ maxToolCalls: 3, maxTokens: 1_000_000 });
    script = () => ({ toolCalls: [{ name: 'bash', args: { command: 'echo again' } }] });
    const proc = await rt.services.processes.create({
      name: 'Loop',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('Loop', ['bash'])],
    });
    const run = rt.services.runs.create(proc.id, 'go');
    const detail = await finished(rt, run.id);
    expect(detail.status).toBe('failed');
    expect(detail.error).toMatch(/Tool call limit exceeded \(3 per run\)/);
    expect(detail.steps[0]?.status).toBe('failed');
    expect(rt.services.runs.events(run.id).some((e) => e.type === 'error')).toBe(true);
  });

  it('fails the run when the token limit is exceeded', async () => {
    const rt = await setup({ maxToolCalls: 100, maxTokens: 50 });
    script = () => ({
      toolCalls: [{ name: 'bash', args: { command: 'true' } }],
      usage: { prompt_tokens: 40, completion_tokens: 20 },
    });
    const proc = await rt.services.processes.create({
      name: 'Tokens',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('T', ['bash'])],
    });
    const detail = await finished(rt, rt.services.runs.create(proc.id, 'go').id);
    expect(detail.status).toBe('failed');
    expect(detail.error).toMatch(/Token limit exceeded/);
  });

  it('returns handleable tool errors to the agent, and fails on LLM errors without retrying', async () => {
    const rt = await setup();
    let seen = '';
    script = (req) => {
      const { toolResults } = stepState(req);
      if (toolResults === 0)
        return {
          toolCalls: [
            { name: 'read_file', args: { path: 'missing.txt' } },
            { name: 'bash', args: { command: 'exit 3' } },
          ],
        };
      seen = JSON.stringify(req.messages.filter((m) => m.role === 'tool'));
      return { toolCalls: [{ name: 'complete_step', args: { output: 'handled' } }] };
    };
    const proc = await rt.services.processes.create({
      name: 'Errors',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('E', ['read_file', 'bash'])],
    });
    const ok = await finished(rt, rt.services.runs.create(proc.id, 'go').id);
    expect(ok.status).toBe('done');
    expect(seen).toContain('No such file or directory');
    expect(seen).toContain('exitCode');
    expect(seen).toMatch(/exitCode.{0,4}3/);

    const before = llm.requests.length;
    script = () => {
      throw new Error('model exploded');
    };
    const failed = await finished(rt, rt.services.runs.create(proc.id, 'go').id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toBeTruthy();
    // Exactly one attempt: no automatic retries.
    expect(llm.requests.length - before).toBe(1);
  });

  it('marks running runs as failed after a restart, and restarts runs with the same input', async () => {
    const rt = await setup();
    script = () => ({ toolCalls: [{ name: 'complete_step', args: { output: 'done' } }] });
    const proc = await rt.services.processes.create({
      name: 'R',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('R', [])],
    });
    rt.worker.stop();
    const run = rt.services.runs.create(proc.id, 'same input');
    rt.db.update(runs).set({ status: 'running' }).where(eq(runs.id, run.id)).run();
    expect(rt.engine.runs.recoverAfterRestart()).toBe(1);
    const failed = rt.services.runs.detail(run.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/restart/);

    const again = rt.services.runs.restart(run.id);
    await rt.engine.runs.advance(again.id);
    const detail = rt.services.runs.detail(again.id);
    expect(detail).toMatchObject({
      status: 'done',
      input: 'same input',
      restartedFromRunId: run.id,
    });
  });

  it('fails fast when the AI provider is not configured', async () => {
    const rt = testRuntime();
    const proc = await rt.services.processes.create({
      name: 'X',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('X', [])],
    });
    const run = rt.services.runs.create(proc.id, 'go');
    await rt.engine.runs.advance(run.id);
    expect(rt.services.runs.detail(run.id)).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/not configured/),
    });
  });
});
