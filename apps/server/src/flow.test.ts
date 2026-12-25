import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase, runs } from '@pm/db';
import type { OpenHumanRequest, ToolId } from '@pm/shared';
import {
  startFakeLlm,
  type FakeReply,
  type FakeRequest,
} from '../../../packages/engine/src/testing/fake-llm.ts';
import { createRuntime } from './runtime.ts';
import { jsonRequest, testConfig } from './test/helpers.ts';

/** The step the model works on (the last step prompt it saw) and the tool results since. */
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

const allText = (req: FakeRequest) => JSON.stringify(req.messages);

let script: (req: FakeRequest) => FakeReply | Promise<FakeReply> = () => ({ text: '' });
let llm: Awaited<ReturnType<typeof startFakeLlm>>;
beforeAll(async () => {
  llm = await startFakeLlm((req) => script(req));
});
afterAll(() => llm.close());

const step = (
  name: string,
  after?: number[],
  extra: { tools?: ToolId[]; requireHuman?: boolean } = {},
) => ({
  name,
  instructions: `Do ${name}`,
  skills: [],
  tools: extra.tools ?? [],
  requireHuman: extra.requireHuman ?? false,
  ...(after ? { after } : {}),
});

const complete = (output: string): FakeReply => ({
  toolCalls: [{ name: 'complete_step', args: { output } }],
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function runtime({ start = true } = {}) {
  const rt = createRuntime(testConfig(), { db: openDatabase(':memory:'), pollMs: 50 });
  rt.services.settings.updateLlm({
    baseUrl: llm.url,
    model: 'fake',
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
    apiKey: 'test-key',
  });
  if (start) rt.worker.start();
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

async function openRequests(rt: ReturnType<typeof runtime>, cookie: string) {
  const res = await rt.app.request('/api/human-requests', { headers: { cookie } });
  return (await res.json()) as OpenHumanRequest[];
}

const processInput = (name: string, steps: ReturnType<typeof step>[]) => ({
  name,
  description: '',
  enabled: true,
  secretIds: [],
  steps,
});

describe('step flow', () => {
  it('stores dependencies, defaults to the previous step and rejects forward references', async () => {
    const rt = runtime();
    const proc = await rt.services.processes.create(
      processInput('P', [step('A'), step('B', []), step('C'), step('D', [1, 2])]),
    );
    const [a, b, c, d] = proc.steps;
    expect(a!.dependsOn).toEqual([]);
    expect(b!.dependsOn).toEqual([]);
    expect(c!.dependsOn).toEqual([b!.id]);
    expect(d!.dependsOn).toEqual([b!.id, c!.id]);

    // Dependencies keep pointing at the right steps when existing steps are kept by id.
    const updated = await rt.services.processes.update(proc.id, {
      ...processInput('P', []),
      steps: [
        { ...step('B', []), id: b!.id },
        { ...step('New', [0]) },
        { ...step('D', [0, 1]), id: d!.id },
      ],
    });
    expect(updated.steps.map((s) => s.name)).toEqual(['B', 'New', 'D']);
    expect(updated.steps[2]!.dependsOn).toEqual([b!.id, updated.steps[1]!.id]);

    await expect(
      rt.services.processes.create(processInput('Bad', [step('A', [1]), step('B')])),
    ).rejects.toThrow(/can only run after steps that come before it/);
  });

  it('runs a fork at the same time and gives the join every result', async () => {
    const started = { licence: deferred(), pricing: deferred() };
    let joinRequest: FakeRequest | undefined;
    script = async (req) => {
      const { step: n } = stepState(req);
      if (n === 1) return complete('Topic: Acme Notes');
      if (n === 2) {
        started.licence.resolve();
        // Only answers once the other branch has called the model too: proves concurrency.
        await started.pricing.promise;
        expect(allText(req)).toContain('Topic: Acme Notes');
        expect(allText(req)).not.toContain('# Step 3 of');
        return complete('Licence: MIT');
      }
      if (n === 3) {
        started.pricing.resolve();
        await started.licence.promise;
        expect(allText(req)).not.toContain('# Step 2 of');
        return complete('Price: 5 euro');
      }
      joinRequest = req;
      return complete('Report done');
    };

    const rt = runtime();
    const proc = await rt.services.processes.create(
      processInput('Fork', [
        step('Intake'),
        step('Licence', [0]),
        step('Pricing', [0]),
        step('Report', [1, 2]),
      ]),
    );
    const run = rt.services.runs.create(proc.id, 'Check Acme Notes');
    await rt.worker.idle();

    const detail = rt.services.runs.detail(run.id);
    expect(detail.status).toBe('done');
    const ids = proc.steps.map((s) => s.id);
    expect(detail.steps.map((s) => [s.name, s.status, s.dependsOn])).toEqual([
      ['Intake', 'done', []],
      ['Licence', 'done', [ids[0]]],
      ['Pricing', 'done', [ids[0]]],
      ['Report', 'done', [ids[1], ids[2]]],
    ]);

    // The join starts fresh with the results of all earlier steps, not their conversations.
    const text = allText(joinRequest!);
    expect(text).toContain('## Results of earlier steps');
    expect(text).toContain('<step_result name=\\"Intake\\">\\nTopic: Acme Notes');
    expect(text).toContain('<step_result name=\\"Licence\\">\\nLicence: MIT');
    expect(text).toContain('<step_result name=\\"Pricing\\">\\nPrice: 5 euro');
    expect(text).not.toMatch(/# Step [123] of/);
    // The system prompt describes the flow.
    expect(text).toContain('2. Licence (after: Intake)');
    expect(text).toContain('4. Report (after: Licence, Pricing)');
  });

  it('lets a short path go on while a long one is still busy', async () => {
    const legalDone = deferred();
    let legalRequest: FakeRequest | undefined;
    script = async (req) => {
      const { step: n } = stepState(req);
      if (n === 1) return complete('Topic: Acme Notes');
      if (n === 2) return complete('Licence: MIT');
      if (n === 3) {
        // Legal comes after Licence and continues its conversation, not Pricing's.
        legalRequest = req;
        legalDone.resolve();
        return complete('Legal: fine');
      }
      if (n === 4) {
        // Pricing only finishes after Legal: Legal did not wait for Pricing.
        await legalDone.promise;
        return complete('Price: 5 euro');
      }
      return complete('Report done');
    };

    const rt = runtime();
    const proc = await rt.services.processes.create(
      processInput('Paths', [
        step('Intake'),
        step('Licence', [0]),
        step('Legal', [1]),
        step('Pricing', [0]),
        step('Report', [2, 3]),
      ]),
    );
    const run = rt.services.runs.create(proc.id, 'go');
    await rt.worker.idle();

    expect(rt.services.runs.detail(run.id).status).toBe('done');
    const text = allText(legalRequest!);
    expect(text).toContain('# Step 2 of 5: Licence');
    expect(text).toContain('Licence: MIT');
    expect(text).not.toContain('# Step 4 of');
    expect(text).toContain('## Steps that may run at the same time\\nPricing.');
  });

  it('aborts the other steps and fails the run when one step fails', async () => {
    const slowStarted = deferred();
    script = async (req) => {
      const { step: n } = stepState(req);
      if (n === 1) {
        slowStarted.resolve();
        // Answers far too late; the abort has to end this step first.
        await new Promise((r) => setTimeout(r, 3000));
        return complete('too late');
      }
      await slowStarted.promise;
      return { error: { status: 500, body: { error: { message: 'model exploded' } } } };
    };

    const rt = runtime();
    const proc = await rt.services.processes.create(
      processInput('Fails', [step('Slow', []), step('Broken', []), step('Never', [0, 1])]),
    );
    const started = Date.now();
    const run = rt.services.runs.create(proc.id, 'go');
    await rt.worker.idle();

    const detail = rt.services.runs.detail(run.id);
    expect(detail.status).toBe('failed');
    expect(detail.error).toContain('model exploded');
    expect(detail.steps.map((s) => s.status)).toEqual(['failed', 'failed', 'pending']);
    // The slow step was aborted, not waited for.
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('lets a step ask the human while another keeps running, and resumes it right away', async () => {
    const answered = deferred();
    let joinRequest: FakeRequest | undefined;
    script = async (req) => {
      const { step: n, toolResults } = stepState(req);
      if (n === 1) {
        if (toolResults === 0)
          return { toolCalls: [{ name: 'ask_human', args: { question: 'Which vendor?' } }] };
        expect(allText(req)).toContain('Vendor X');
        answered.resolve();
        return complete('Vendor: X');
      }
      if (n === 2) {
        // Keeps working until the other step has its answer.
        await answered.promise;
        return complete('Budget: ok');
      }
      joinRequest = req;
      return complete('Done');
    };

    const rt = runtime();
    const cookie = await loginCookie(rt);
    const proc = await rt.services.processes.create(
      processInput('Ask', [
        step('Vendor', [], { tools: ['ask_human'] }),
        step('Budget', []),
        step('End', [0, 1]),
      ]),
    );
    const run = rt.services.runs.create(proc.id, 'go');

    // The question is open while the run is still running (the other step works).
    let open: OpenHumanRequest[] = [];
    await waitFor(() => {
      void openRequests(rt, cookie).then((o) => (open = o));
      return open.length === 1;
    });
    expect(rt.services.runs.summary(run.id).status).toBe('running');
    expect(open[0]).toMatchObject({ kind: 'question', stepName: 'Vendor' });

    const res = await rt.app.request(
      `/api/human-requests/${open[0]!.id}/answer`,
      jsonRequest(cookie, 'POST', { answer: 'Vendor X' }),
    );
    expect(res.status).toBe(200);
    await rt.worker.idle();

    expect(rt.services.runs.detail(run.id).status).toBe('done');
    const statuses = rt.services.runs
      .events(run.id)
      .filter((e) => e.type === 'status_change' && e.payload.scope === 'run')
      .map((e) => e.payload.status);
    expect(statuses).not.toContain('waiting_for_human');
    expect(allText(joinRequest!)).toContain('Vendor: X');
    expect(allText(joinRequest!)).toContain('Budget: ok');
  });

  it('waits for approval only when nothing else can run, and passes the decision on', async () => {
    let joinRequest: FakeRequest | undefined;
    script = (req) => {
      const { step: n } = stepState(req);
      if (n === 1) return complete('Assessment: approve');
      if (n === 2) return complete('Security: fine');
      joinRequest = req;
      return complete('Finalized');
    };

    const rt = runtime();
    const cookie = await loginCookie(rt);
    const proc = await rt.services.processes.create(
      processInput('Approve', [
        step('Assess', [], { requireHuman: true }),
        step('Security', []),
        step('Finalize', [0, 1]),
      ]),
    );
    const run = rt.services.runs.create(proc.id, 'go');
    await waitFor(() => rt.services.runs.summary(run.id).status === 'waiting_for_human');
    let detail = rt.services.runs.detail(run.id);
    expect(detail.steps.map((s) => s.status)).toEqual(['waiting_for_human', 'done', 'pending']);

    const [request] = await openRequests(rt, cookie);
    expect(request).toMatchObject({ kind: 'approval', question: 'Assessment: approve' });
    await rt.app.request(
      `/api/human-requests/${request!.id}/answer`,
      jsonRequest(cookie, 'POST', { answer: 'Go ahead', decision: 'approved' }),
    );
    await rt.worker.idle();

    detail = rt.services.runs.detail(run.id);
    expect(detail.status).toBe('done');
    const text = allText(joinRequest!);
    expect(text).toContain(
      'Assessment: approve\\nHuman review: APPROVED. Comment from the human: Go ahead',
    );
    expect(text).toContain('Security: fine');
  });

  it('runs snapshots from before dependencies one step after the other', async () => {
    let secondRequest: FakeRequest | undefined;
    script = (req) => {
      const { step: n } = stepState(req);
      if (n === 1) return complete('First result');
      secondRequest = req;
      return complete('Second result');
    };
    const rt = runtime({ start: false });
    const proc = await rt.services.processes.create(
      processInput('Old', [step('One'), step('Two')]),
    );
    const run = rt.services.runs.create(proc.id, 'go');
    // An old snapshot has no dependsOn on its steps.
    const row = rt.db.select().from(runs).where(eq(runs.id, run.id)).get()!;
    const snapshot = row.processSnapshot as { steps: Record<string, unknown>[] };
    for (const s of snapshot.steps) delete s.dependsOn;
    rt.db.update(runs).set({ processSnapshot: snapshot }).where(eq(runs.id, run.id)).run();

    rt.worker.start();
    await rt.worker.idle();
    expect(rt.services.runs.detail(run.id).status).toBe('done');
    // The second step continued the first step's conversation, as before.
    expect(allText(secondRequest!)).toContain('First result');
    expect(allText(secondRequest!)).toContain('# Step 1 of 2: One');
  });
});
