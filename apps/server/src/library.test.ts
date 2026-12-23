import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Process, Skill, SkillSummary } from '@pm/shared';
import { parseSkillFile } from './services/skills.ts';
import { jsonRequest, login, testApp } from './test/helpers.ts';

async function setup() {
  const t = testApp();
  const cookie = await login(t.app);
  const call = async <T>(method: string, path: string, body?: unknown) => {
    const res = await t.app.request(`/api${path}`, jsonRequest(cookie, method, body));
    const text = await res.text();
    return { status: res.status, data: (text ? JSON.parse(text) : undefined) as T };
  };
  return { ...t, call, skillsDir: join(t.config.dataDir, 'skills') };
}

const step = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  instructions: `Do ${name}`,
  skills: [],
  tools: [],
  requireHuman: false,
  ...extra,
});

describe('skills', () => {
  it('writes a valid SKILL.md for a skill created through the API', async () => {
    const { call, skillsDir } = await setup();
    const res = await call<Skill>('POST', '/skills', {
      name: 'check-licence',
      description: 'Checks: the licence of a software package.',
      body: '# Check licence\n\n1. Find the licence.',
    });
    expect(res.status).toBe(201);
    const text = await readFile(join(skillsDir, 'check-licence', 'SKILL.md'), 'utf8');
    const parsed = parseSkillFile(text);
    expect(parsed.frontmatter).toEqual({
      name: 'check-licence',
      description: 'Checks: the licence of a software package.',
    });
    expect(parsed.body.trim()).toBe('# Check licence\n\n1. Find the licence.');
  });

  it('shows a skill that was placed on disk by hand, including extra files', async () => {
    const { call, skillsDir } = await setup();
    await mkdir(join(skillsDir, 'manual-skill', 'scripts'), { recursive: true });
    await writeFile(
      join(skillsDir, 'manual-skill', 'SKILL.md'),
      '---\nname: manual-skill\ndescription: Added by hand\nlicense: MIT\n---\n\nBody text\n',
    );
    await writeFile(join(skillsDir, 'manual-skill', 'scripts', 'x.py'), 'print(1)');
    const list = await call<SkillSummary[]>('GET', '/skills');
    expect(list.data).toEqual([{ name: 'manual-skill', description: 'Added by hand' }]);
    const skill = await call<Skill>('GET', '/skills/manual-skill');
    expect(skill.data.body).toBe('Body text\n');
    expect(skill.data.files).toEqual(['scripts/x.py']);

    // Updating keeps extra frontmatter fields.
    await call('PUT', '/skills/manual-skill', { description: 'Changed', body: 'New body' });
    const text = await readFile(join(skillsDir, 'manual-skill', 'SKILL.md'), 'utf8');
    expect(parseSkillFile(text).frontmatter).toEqual({
      name: 'manual-skill',
      description: 'Changed',
      license: 'MIT',
    });
  });

  it('reports broken skills instead of failing the list', async () => {
    const { call, skillsDir } = await setup();
    await mkdir(join(skillsDir, 'broken'), { recursive: true });
    await writeFile(join(skillsDir, 'broken', 'SKILL.md'), 'no frontmatter');
    const list = await call<SkillSummary[]>('GET', '/skills');
    expect(list.data[0]?.name).toBe('broken');
    expect(list.data[0]?.error).toMatch(/frontmatter/);
  });

  it('rejects invalid names, duplicates and path traversal', async () => {
    const { call } = await setup();
    expect(
      (await call('POST', '/skills', { name: 'Bad Name', description: 'x', body: '' })).status,
    ).toBe(400);
    expect((await call('POST', '/skills', { name: 'ok', description: 'x', body: '' })).status).toBe(
      201,
    );
    expect((await call('POST', '/skills', { name: 'ok', description: 'x', body: '' })).status).toBe(
      409,
    );
    expect((await call('GET', '/skills/..%2F..%2Fetc')).status).toBe(400);
  });
});

describe('scripts', () => {
  it('creates global and process scripts as executable files', async () => {
    const { call, config } = await setup();
    const proc = await call<Process>('POST', '/processes', {
      name: 'P',
      description: '',
      enabled: true,
      secretIds: [],
      steps: [step('one')],
    });
    expect(
      (
        await call('POST', '/scripts', {
          scope: 'global',
          name: 'hello.sh',
          content: '#!/bin/sh\necho hi\n',
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call('POST', '/scripts', {
          scope: proc.data.id,
          name: 'check.py',
          content: 'print(1)\n',
        })
      ).status,
    ).toBe(201);
    const file = join(config.dataDir, 'scripts', proc.data.id, 'check.py');
    expect((await stat(file)).mode & 0o111).toBeTruthy();
    const list = await call<{ scope: string; scopeLabel: string; name: string }[]>(
      'GET',
      '/scripts',
    );
    expect(list.data.map((s) => `${s.scopeLabel}/${s.name}`)).toEqual([
      'Global/hello.sh',
      'P/check.py',
    ]);
    expect(
      (await call('POST', '/scripts', { scope: 'global', name: '../evil', content: '' })).status,
    ).toBe(400);

    // Deleting the process removes its scripts.
    await call('DELETE', `/processes/${proc.data.id}`);
    expect((await call<unknown[]>('GET', '/scripts')).data).toHaveLength(1);
  });
});

describe('processes', () => {
  it('creates, reorders, saves and reopens a three-step process without losing data', async () => {
    const { call } = await setup();
    await call('POST', '/skills', {
      name: 'research',
      description: 'Research things',
      body: 'How to research',
    });
    const secret = await call<{ id: string }>('POST', '/secrets', {
      name: 'API_TOKEN',
      value: 'x',
    });

    const created = await call<Process>('POST', '/processes', {
      name: 'Software approval',
      description: 'Approve software requests',
      enabled: true,
      secretIds: [secret.data.id],
      steps: [
        step('Research', { skills: ['research'], tools: ['web_search', 'fetch_url'] }),
        step('Assessment', { requireHuman: true }),
        step('Finalize', { tools: ['write_file'] }),
      ],
    });
    expect(created.status).toBe(201);
    const [a, b, c] = created.data.steps;

    // Move "Finalize" to the top and change one field.
    const reordered = await call<Process>('PUT', `/processes/${created.data.id}`, {
      ...created.data,
      steps: [{ ...c, instructions: 'Changed' }, a, b],
    });
    expect(reordered.status).toBe(200);

    const reopened = (await call<Process>('GET', `/processes/${created.data.id}`)).data;
    expect(reopened.name).toBe('Software approval');
    expect(reopened.secretIds).toEqual([secret.data.id]);
    expect(reopened.steps.map((s) => s.name)).toEqual(['Finalize', 'Research', 'Assessment']);
    expect(reopened.steps.map((s) => s.id)).toEqual([c!.id, a!.id, b!.id]);
    expect(reopened.steps[0]).toMatchObject({
      instructions: 'Changed',
      tools: ['write_file'],
      order: 0,
    });
    expect(reopened.steps[1]).toMatchObject({
      skills: ['research'],
      tools: ['web_search', 'fetch_url'],
    });
    expect(reopened.steps[2]).toMatchObject({ requireHuman: true });

    // Removing a step deletes it.
    await call('PUT', `/processes/${created.data.id}`, { ...reopened, steps: [reopened.steps[1]] });
    expect((await call<Process>('GET', `/processes/${created.data.id}`)).data.steps).toHaveLength(
      1,
    );

    const list = await call<{ stepCount: number }[]>('GET', '/processes');
    expect(list.data[0]?.stepCount).toBe(1);
  });

  it('validates input', async () => {
    const { call } = await setup();
    const base = { name: 'X', description: '', enabled: true, secretIds: [], steps: [step('a')] };
    expect((await call('POST', '/processes', { ...base, steps: [] })).status).toBe(400);
    expect(
      (await call('POST', '/processes', { ...base, steps: [step('a', { skills: ['missing'] })] }))
        .status,
    ).toBe(400);
    expect(
      (await call('POST', '/processes', { ...base, steps: [step('a', { tools: ['rm_rf'] })] }))
        .status,
    ).toBe(400);
    expect((await call('POST', '/processes', { ...base, secretIds: ['nope'] })).status).toBe(400);
    expect((await call('GET', '/processes/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });
});
