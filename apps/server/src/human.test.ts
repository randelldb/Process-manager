import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '@pm/db';
import type { OpenHumanRequest, ToolId } from '@pm/shared';
import {
  startFakeLlm,
  type FakeReply,
  type FakeRequest,
} from '../../../packages/engine/src/testing/fake-llm.ts';
import { createRuntime } from './runtime.ts';
import { jsonRequest, testConfig } from './test/helpers.ts';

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
  return { step, toolResults };
}

let script: (req: FakeRequest) => FakeReply = () => ({ text: '' });
let llm: Awaited<ReturnType<typeof startFakeLlm>>;
beforeAll(async () => {
  llm = await startFakeLlm((req) => script(req));
});
afterAll(() => llm.close());

const step = (name: string, tools: ToolId[], extra = {}) => ({
  name,
  instructions: `Do ${name}`,
  skills: [],
  tools,
  requireHuman: false,
  ...extra,
});

function runtime(config = testConfig(), dbFile = ':memory:') {
  const rt = createRuntime(config, { db: openDatabase(dbFile), pollMs: 50 });
  rt.services.settings.updateLlm({
    baseUrl: llm.url,
    model: 'fake',
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
    apiKey: 'test-key',
  });
  return rt;
}

async function loginCookie(rt: ReturnType<typeof runtime>) {
  const res = await rt.app.request(
    '/api/auth/login',
    jsonRequest('', 'POST', { username: 'admin', password: 'correct horse' }),
  );
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

async function waitFor(check: () => boolean, ms = 5000) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('human in the loop', () => {
  it('pauses on ask_human, shows the request, and finishes after the answer', async () => {
    let sawAnswer = '';
    script = (req) => {
      const { toolResults } = stepState(req);
      if (toolResults === 0)
        return {
          toolCalls: [{ name: 'ask_human', args: { question: 'Which licence tier do you need?' } }],
        };
      sawAnswer = JSON.stringify(req.messages.at(-1));
      return { toolCalls: [{ name: 'complete_step', args: { output: 'Using the team tier' } }] };
    };
    const rt = runtime();
    rt.worker.start();
    const cookie = await loginCookie(rt);
    const proc = await rt.services.processes.create({
      name: 'Ask',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('Ask', ['ask_human'])],
    });
    const run = rt.services.runs.create(proc.id, 'go');
    await waitFor(() => rt.services.runs.summary(run.id).status === 'waiting_for_human');

    const open = (await (
      await rt.app.request('/api/human-requests', { headers: { cookie } })
    ).json()) as OpenHumanRequest[];
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      kind: 'question',
      question: 'Which licence tier do you need?',
      processName: 'Ask',
      stepName: 'Ask',
    });
    expect(rt.services.runs.detail(run.id).steps[0]?.status).toBe('waiting_for_human');

    const res = await rt.app.request(
      `/api/human-requests/${open[0]!.id}/answer`,
      jsonRequest(cookie, 'POST', { answer: 'The team tier' }),
    );
    expect(res.status).toBe(200);
    await rt.worker.idle();
    const detail = rt.services.runs.detail(run.id);
    expect(detail.status).toBe('done');
    expect(detail.steps[0]?.output).toBe('Using the team tier');
    expect(sawAnswer).toContain('The team tier');
    expect(sawAnswer).toMatch(/"role":"tool","tool_call_id":"call_\d+_0"/);
    expect(detail.humanRequests[0]).toMatchObject({ answer: 'The team tier' });
    const types = rt.services.runs.events(run.id).map((e) => e.type);
    expect(types).toContain('human_question');
    expect(types).toContain('human_answer');

    // Answering twice is refused.
    const again = await rt.app.request(
      `/api/human-requests/${open[0]!.id}/answer`,
      jsonRequest(cookie, 'POST', { answer: 'x' }),
    );
    expect(again.status).toBe(409);
    expect(
      await (await rt.app.request('/api/human-requests', { headers: { cookie } })).json(),
    ).toEqual([]);
    rt.worker.stop();
  });

  it('pauses after a requireHuman step and shows the decision to the next step', async () => {
    let nextStepSaw = '';
    script = (req) => {
      const { step: n } = stepState(req);
      if (n === 1)
        return {
          toolCalls: [
            { name: 'complete_step', args: { output: 'Recommendation: approve Acme Notes' } },
          ],
        };
      nextStepSaw = JSON.stringify(req.messages);
      return { toolCalls: [{ name: 'complete_step', args: { output: 'Final: approved' } }] };
    };
    const rt = runtime();
    rt.worker.start();
    const cookie = await loginCookie(rt);
    const proc = await rt.services.processes.create({
      name: 'Approve',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('Assessment', [], { requireHuman: true }), step('Finalize', [])],
    });
    const run = rt.services.runs.create(proc.id, 'go');
    await waitFor(() => rt.services.runs.summary(run.id).status === 'waiting_for_human');
    const waiting = rt.services.runs.detail(run.id);
    expect(waiting.steps.map((s) => s.status)).toEqual(['waiting_for_human', 'pending']);
    expect(waiting.steps[0]?.output).toBe('Recommendation: approve Acme Notes');
    const request = waiting.humanRequests[0]!;
    expect(request).toMatchObject({
      kind: 'approval',
      question: 'Recommendation: approve Acme Notes',
    });

    // An approval needs a decision.
    expect(
      (
        await rt.app.request(
          `/api/human-requests/${request.id}/answer`,
          jsonRequest(cookie, 'POST', { answer: 'ok' }),
        )
      ).status,
    ).toBe(400);
    await rt.app.request(
      `/api/human-requests/${request.id}/answer`,
      jsonRequest(cookie, 'POST', { answer: 'Only for the sales team', decision: 'approved' }),
    );
    await rt.worker.idle();
    const detail = rt.services.runs.detail(run.id);
    expect(detail.status).toBe('done');
    expect(detail.steps.map((s) => s.status)).toEqual(['done', 'done']);
    expect(nextStepSaw).toContain('Human review of step \\"Assessment\\": APPROVED.');
    expect(nextStepSaw).toContain('Only for the sales team');
    rt.worker.stop();
  });

  it('keeps a waiting run across a server restart and resumes it after the answer', async () => {
    const config = testConfig();
    const dbFile = join(config.dataDir, 'db', 'app.sqlite');
    script = (req) => {
      const { toolResults } = stepState(req);
      if (toolResults === 0)
        return { toolCalls: [{ name: 'ask_human', args: { question: 'Go ahead?' } }] };
      return { toolCalls: [{ name: 'complete_step', args: { output: 'Went ahead' } }] };
    };

    const first = runtime(config, dbFile);
    first.worker.start();
    const proc = await first.services.processes.create({
      name: 'Restart',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('Wait', ['ask_human'])],
    });
    const run = first.services.runs.create(proc.id, 'go');
    await waitFor(() => first.services.runs.summary(run.id).status === 'waiting_for_human');
    first.worker.stop();
    first.db.$client.close();

    // "Restart": a new runtime on the same database file.
    const second = createRuntime(config, { db: openDatabase(dbFile), pollMs: 50 });
    second.worker.start(); // runs recovery: waiting runs must stay waiting
    expect(second.services.runs.summary(run.id).status).toBe('waiting_for_human');
    const cookie = await loginCookie(second as ReturnType<typeof runtime>);
    const [open] = (await (
      await second.app.request('/api/human-requests', { headers: { cookie } })
    ).json()) as OpenHumanRequest[];
    await second.app.request(
      `/api/human-requests/${open!.id}/answer`,
      jsonRequest(cookie, 'POST', { answer: 'Yes' }),
    );
    await second.worker.idle();
    expect(second.services.runs.detail(run.id)).toMatchObject({
      status: 'done',
      steps: [{ output: 'Went ahead' }],
    });
    second.worker.stop();
  });
});
