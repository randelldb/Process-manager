import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '@pm/db';
import type { AssistantMessageView, Process } from '@pm/shared';
import {
  startFakeLlm,
  type FakeReply,
  type FakeRequest,
} from '../../../packages/engine/src/testing/fake-llm.ts';
import { createRuntime } from './runtime.ts';
import { parseSkillFile } from './services/skills.ts';
import { jsonRequest, testConfig } from './test/helpers.ts';

let script: (req: FakeRequest) => FakeReply = () => ({ text: 'ok' });
let llm: Awaited<ReturnType<typeof startFakeLlm>>;
beforeAll(async () => {
  llm = await startFakeLlm((req) => script(req));
});
afterAll(() => llm.close());

const lastUser = (req: FakeRequest) =>
  String([...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '');
const toolResultsAfterLastUser = (req: FakeRequest) => {
  const i = req.messages.map((m) => m.role).lastIndexOf('user');
  return req.messages.slice(i + 1).filter((m) => m.role === 'tool');
};

async function setup() {
  const config = testConfig();
  const rt = createRuntime(config, { db: openDatabase(':memory:'), pollMs: 50 });
  await rt.memory.init();
  rt.services.settings.updateLlm({
    baseUrl: llm.url,
    model: 'fake',
    inputPricePerMillion: 0,
    outputPricePerMillion: 0,
    apiKey: 'test-key',
  });
  const cookie = (
    await rt.app.request(
      '/api/auth/login',
      jsonRequest('', 'POST', { username: 'admin', password: 'correct horse' }),
    )
  ).headers
    .get('set-cookie')!
    .split(';')[0]!;
  /** Sends a chat message through the HTTP API and returns the streamed events. */
  const chat = async (sessionId: string, text: string) => {
    const res = await rt.app.request(
      `/api/assistant/sessions/${sessionId}/messages`,
      jsonRequest(cookie, 'POST', { text }),
    );
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const raw = await res.text();
    return raw
      .split('\n\n')
      .filter((b) => b.includes('data:'))
      .map(
        (b) =>
          JSON.parse(
            b
              .split('\n')
              .find((l) => l.startsWith('data:'))!
              .slice(5),
          ) as { type: string; [k: string]: unknown },
      );
  };
  const get = async <T>(path: string) =>
    (await (await rt.app.request(`/api${path}`, { headers: { cookie } })).json()) as T;
  return { rt, config, chat, get };
}

describe('assistant', () => {
  it('creates a valid skill from one prompt and reports the change with a link', async () => {
    script = (req) => {
      if (!lastUser(req).includes('licence')) return { text: '?' };
      if (toolResultsAfterLastUser(req).length === 0) {
        return {
          text: 'I will create it. ',
          toolCalls: [
            {
              name: 'create_skill',
              args: {
                name: 'check-licence',
                description:
                  'Checks the licence of a software package. Use when software is requested.',
                body: '# Check licence\n\n1. Find the licence on the vendor site.\n2. Classify it.',
              },
            },
          ],
        };
      }
      return { text: 'Created the skill **check-licence**.' };
    };
    const { rt, config, chat, get } = await setup();
    const session = crypto.randomUUID();
    const events = await chat(
      session,
      'Create a skill that checks the licence of a software package',
    );
    expect(events.map((e) => e.type)).toContain('text');
    const change = events.find((e) => e.type === 'change');
    expect(change).toMatchObject({
      change: {
        kind: 'skill',
        action: 'created',
        label: 'check-licence',
        link: '/skills/check-licence',
      },
    });
    expect(events.at(-1)?.type).toBe('done');

    const file = await readFile(
      join(config.dataDir, 'skills', 'check-licence', 'SKILL.md'),
      'utf8',
    );
    expect(parseSkillFile(file).frontmatter.name).toBe('check-licence');
    expect((await rt.services.skills.list()).map((s) => s.name)).toEqual(['check-licence']);

    const messages = await get<AssistantMessageView[]>(`/assistant/sessions/${session}`);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1]).toMatchObject({
      text: 'I will create it. Created the skill **check-licence**.',
      changes: [{ kind: 'skill' }],
    });
    expect((await get<{ id: string; title: string }[]>('/assistant/sessions'))[0]).toMatchObject({
      id: session,
      title: expect.stringContaining('Create a skill'),
    });
  });

  it('creates a multi-step process from one prompt that can be run directly', async () => {
    script = (req) => {
      if (req.tools?.some((t) => t.function.name === 'complete_step')) {
        // This is a process run, not the assistant.
        return { toolCalls: [{ name: 'complete_step', args: { output: 'step done' } }] };
      }
      const results = toolResultsAfterLastUser(req);
      if (results.length === 0) return { toolCalls: [{ name: 'list_tools', args: {} }] };
      if (results.length === 1) {
        return {
          toolCalls: [
            {
              name: 'create_process',
              args: {
                name: 'Software approval',
                description: 'Handles requests to approve new software.',
                enabled: true,
                secrets: [],
                steps: [
                  {
                    name: 'Research',
                    instructions: 'Research the software.',
                    skills: [],
                    tools: ['web_search', 'fetch_url'],
                    requireHuman: false,
                  },
                  {
                    name: 'Assessment',
                    instructions: 'Recommend approve or reject.',
                    skills: [],
                    tools: [],
                    requireHuman: false,
                  },
                  {
                    name: 'Finalize',
                    instructions: 'Write the result.',
                    skills: [],
                    tools: ['write_file'],
                    requireHuman: false,
                  },
                ],
              },
            },
          ],
        };
      }
      return { text: 'Created the process.' };
    };
    const { rt, chat } = await setup();
    const events = await chat(
      crypto.randomUUID(),
      'Set up a software approval process with research, assessment and finalize steps',
    );
    const change = events.find((e) => e.type === 'change') as unknown as {
      change: { link: string };
    };
    expect(change.change.link).toMatch(/^\/processes\/[0-9a-f-]{36}$/);
    const id = change.change.link.split('/').pop()!;
    const proc: Process = rt.services.processes.get(id);
    expect(proc.steps.map((s) => s.name)).toEqual(['Research', 'Assessment', 'Finalize']);

    // "Run now"
    rt.worker.start();
    const res = await rt.app.request(
      `/api/processes/${id}/run`,
      jsonRequest(
        (
          await rt.app.request(
            '/api/auth/login',
            jsonRequest('', 'POST', { username: 'admin', password: 'correct horse' }),
          )
        ).headers
          .get('set-cookie')!
          .split(';')[0]!,
        'POST',
        { input: 'Software approval for Miro' },
      ),
    );
    expect(res.status).toBe(201);
    const run = (await res.json()) as { id: string };
    await rt.worker.idle();
    expect(rt.services.runs.summary(run.id).status).toBe('done');
    rt.worker.stop();
  });

  it('remembers what it was told in one chat in a new chat', async () => {
    let secondSessionPrompt = '';
    let searchResult = '';
    script = (req) => {
      const text = lastUser(req);
      const results = toolResultsAfterLastUser(req);
      if (text.includes('remember')) {
        if (results.length === 0) {
          return {
            toolCalls: [
              {
                name: 'memory_write',
                args: {
                  path: 'conventions.md',
                  content: '- Software approvals go to the IT department (it@company.test).',
                  mode: 'append',
                },
              },
            ],
          };
        }
        if (results.length === 1) {
          return {
            toolCalls: [
              {
                name: 'memory_write',
                args: {
                  path: 'index.md',
                  content: '- conventions.md: conventions of the administrator',
                  mode: 'append',
                },
              },
            ],
          };
        }
        return { text: 'Noted.' };
      }
      if (text.includes('Who handles')) {
        secondSessionPrompt = String(req.messages[0]?.content);
        if (results.length === 0)
          return {
            toolCalls: [
              { name: 'memory_search', args: { query: 'software approvals department' } },
            ],
          };
        searchResult = JSON.stringify(results);
        return { text: 'The IT department.' };
      }
      return { text: '?' };
    };
    const { chat, rt } = await setup();
    await chat(
      crypto.randomUUID(),
      'Please remember: software approvals go to the IT department (it@company.test).',
    );
    const second = crypto.randomUUID();
    const events = await chat(second, 'Who handles software approvals?');
    // The new chat has none of the old messages, but the memory index is in the system prompt...
    expect(secondSessionPrompt).toContain('conventions.md: conventions of the administrator');
    expect(secondSessionPrompt).not.toContain('Please remember');
    // ...and search finds the stored fact.
    expect(searchResult).toContain('go to the IT **department**');
    expect(
      events
        .filter((e) => e.type === 'text')
        .map((e) => e.delta)
        .join(''),
    ).toBe('The IT department.');
    expect(rt.memory.search('approvals')[0]?.path).toBe('conventions.md');
  });

  it('keeps the conversation within a session, returns validation errors to the model and has no run, bash or secret-value tools', async () => {
    let offered: string[] = [];
    let secondTurn = '';
    let toolResult = '';
    script = (req) => {
      offered = (req.tools ?? []).map((t) => t.function.name);
      const text = lastUser(req);
      if (text === 'first') return { text: 'First answer.' };
      secondTurn = JSON.stringify(req.messages);
      const results = toolResultsAfterLastUser(req);
      if (results.length === 0)
        return {
          toolCalls: [
            { name: 'create_skill', args: { name: 'Bad Name', description: 'x', body: '' } },
            { name: 'list_secret_names', args: {} },
          ],
        };
      toolResult = JSON.stringify(results);
      return { text: 'Fixed.' };
    };
    const { chat, rt } = await setup();
    rt.services.secrets.create('GITHUB_TOKEN', 'ghp_value_should_not_leak');
    const session = crypto.randomUUID();
    await chat(session, 'first');
    const events = await chat(session, 'second');
    expect(secondTurn).toContain('First answer.');
    expect(toolResult).toContain('Use lowercase letters, digits and hyphens');
    expect(toolResult).toContain('GITHUB_TOKEN');
    expect(toolResult).not.toContain('ghp_value_should_not_leak');
    expect(events.at(-1)?.type).toBe('done');
    expect(offered).not.toEqual(expect.arrayContaining(['bash']));
    for (const forbidden of ['bash', 'run_script', 'start_run', 'run_process', 'read_secret'])
      expect(offered).not.toContain(forbidden);
    expect(offered).toEqual(
      expect.arrayContaining([
        'create_skill',
        'create_process',
        'memory_search',
        'memory_write',
        'list_secret_names',
        'list_tools',
      ]),
    );
  });
});
