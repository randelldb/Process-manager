/**
 * Sandbox self-test. Runs INSIDE the Docker image as the `app` user (see sandbox.docker.test.ts)
 * and checks that agent commands cannot read what they should not. Prints a JSON report and
 * exits with code 1 when a check fails.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { Sandbox, toolDefinitions, type ToolContext } from '@pm/engine';

const sandbox = new Sandbox({ dataDir: '/data', mode: 'sudo' });
const runA = crypto.randomUUID();
const runB = crypto.randomUUID();
const results: { check: string; ok: boolean; detail?: string }[] = [];

const sh = (runId: string, command: string, env: Record<string, string> = {}, timeoutMs = 20_000) =>
  sandbox.exec({ runId, argv: ['bash', '-c', command], env, timeoutMs, maxOutputBytes: 64 * 1024 });

function check(name: string, ok: boolean, detail?: string) {
  results.push({ check: name, ok, ...(ok ? {} : { detail }) });
}

// Something secret-looking in the database folder, like the real database.
mkdirSync('/data/db', { recursive: true });
writeFileSync('/data/db/selftest.sqlite', 'database-contents');
writeFileSync('/data/scripts/global/selftest.sh', '#!/bin/sh\necho script-ok\n', { mode: 0o755 });

// 1. The database cannot be read.
{
  const r = await sh(runA, 'cat /data/db/selftest.sqlite; ls /data/db');
  check(
    'cannot read /data/db',
    r.exitCode !== 0 && !r.stdout.includes('database-contents'),
    JSON.stringify(r),
  );
}

// 2. env shows only the linked secret and the base variables.
{
  const r = await sh(runA, 'env', { LINKED_SECRET: 'linked-value' });
  const names = r.stdout
    .trim()
    .split('\n')
    .map((l) => l.split('=')[0])
    .sort();
  const allowed = [
    'HOME',
    'LANG',
    'LINKED_SECRET',
    'OLDPWD',
    'PATH',
    'PWD',
    'SHLVL',
    'TMPDIR',
    '_',
  ];
  check(
    'env contains the linked secret',
    r.stdout.includes('LINKED_SECRET=linked-value'),
    r.stdout,
  );
  check(
    'env contains nothing else',
    names.every((n) => allowed.includes(n!)),
    names.join(','),
  );
  for (const name of ['MASTER_KEY', 'SESSION_SECRET', 'ADMIN_PASSWORD']) {
    check(`env has no ${name}`, !r.stdout.includes(name), r.stdout);
  }
}

// 3. The server's environment (where .env ends up) is not readable.
{
  const r = await sh(runA, 'cat /proc/1/environ');
  check(
    'cannot read the server environment',
    r.exitCode !== 0 && r.stdout === '',
    JSON.stringify(r),
  );
}

// 4. Runs cannot read each other's workspace.
{
  await sh(runA, 'echo run-a-private > private.txt');
  const own = await sh(runA, 'cat private.txt');
  check(
    'a run can read its own workspace',
    own.stdout.trim() === 'run-a-private',
    JSON.stringify(own),
  );
  const other = await sh(runB, `cat /data/runs/${runA}/workspace/private.txt`);
  check(
    "a run cannot read another run's workspace",
    other.exitCode !== 0 && !other.stdout.includes('run-a-private'),
    JSON.stringify(other),
  );
  const list = await sh(runB, 'ls /data/runs');
  check('a run cannot list /data/runs', list.exitCode !== 0, JSON.stringify(list));
  const proc = await sh(
    runB,
    'cat /proc/*/environ 2>/dev/null | tr "\\0" "\\n" | grep -c LINKED || true',
  );
  check(
    "a run cannot read other runs' process environments",
    proc.stdout.trim() === '0',
    proc.stdout,
  );
}

// 5. Identity: a per-run UID in the runner group, no sudo, no other groups.
{
  const a = await sh(runA, 'id -u; id -G');
  const b = await sh(runB, 'id -u');
  const [uid, groups] = a.stdout.trim().split('\n');
  check('runs as a high per-run UID', Number(uid) >= 100_000, a.stdout);
  check('different runs get different UIDs', uid !== b.stdout.trim(), `${uid} ${b.stdout}`);
  check('only the runner group', groups === '10002', groups);
  const s = await sh(runA, 'sudo -n true');
  check('cannot use sudo', s.exitCode !== 0, JSON.stringify(s));
}

// 6. Scripts are readable and runnable but not writable; skills not writable.
{
  const run = await sh(runA, '/data/scripts/global/selftest.sh');
  check('can run a global script', run.stdout.trim() === 'script-ok', JSON.stringify(run));
  const write = await sh(
    runA,
    'echo x > /data/scripts/global/evil.sh; echo x > /data/skills/evil.md',
  );
  check('cannot write scripts or skills', write.exitCode !== 0, JSON.stringify(write));
}

// 7. Time-out and output limit.
{
  const t = await sh(runA, 'sleep 30', {}, 1000);
  check('time-out kills the command', t.timedOut && t.durationMs < 10_000, JSON.stringify(t));
  const big = await sandbox.exec({
    runId: runA,
    argv: ['bash', '-c', 'head -c 200000 /dev/zero | tr "\\0" a'],
    timeoutMs: 20_000,
    maxOutputBytes: 1000,
  });
  check(
    'output is truncated',
    big.truncated && big.stdout.length === 1000,
    String(big.stdout.length),
  );
}

// 8. The real tools: run_script and the file tools go through the same sandbox.
{
  const processId = crypto.randomUUID();
  mkdirSync(`/data/scripts/${processId}`, { recursive: true });
  writeFileSync(
    `/data/scripts/${processId}/probe.sh`,
    '#!/bin/sh\nid -u\ncat /data/db/selftest.sqlite 2>/dev/null || echo no-db\necho "token=$PROCESS_TOKEN"\n',
    { mode: 0o755 },
  );
  const ctx: ToolContext = {
    runId: runA,
    processId,
    env: { PROCESS_TOKEN: 'only-this-process' },
    sandbox,
    scriptsDir: '/data/scripts',
    skills: { list: async () => [], raw: async () => '' },
    webSearch: () => undefined,
    signal: new AbortController().signal,
  };
  const run = (await toolDefinitions.run_script.execute!(
    { scope: 'process', name: 'probe.sh' } as never,
    ctx,
  )) as { stdout: string };
  const [uid, db, token] = run.stdout.trim().split('\n');
  check('run_script runs as the run UID', Number(uid) >= 100_000, run.stdout);
  check('run_script cannot read the database', db === 'no-db', run.stdout);
  check('run_script gets the process secrets', token === 'token=only-this-process', run.stdout);
  await toolDefinitions.write_file.execute!({ path: 'notes/a.md', content: 'hello' } as never, ctx);
  const read = (await toolDefinitions.read_file.execute!({ path: 'notes/a.md' } as never, ctx)) as {
    content: string;
  };
  check(
    'write_file and read_file work in the workspace',
    read.content === 'hello',
    JSON.stringify(read),
  );
  const escape = await toolDefinitions.read_file.execute!(
    { path: '../../db/selftest.sqlite' } as never,
    ctx,
  ).then(
    (r) => JSON.stringify(r),
    (e: Error) => `error: ${e.message}`,
  );
  check(
    'read_file cannot leave the workspace',
    escape.startsWith('error:') && !escape.includes('database-contents'),
    escape,
  );
  const link = await sh(runA, 'ln -sf /data/db/selftest.sqlite link.txt');
  const viaLink = await toolDefinitions.read_file.execute!({ path: 'link.txt' } as never, ctx).then(
    (r) => JSON.stringify(r),
    (e: Error) => `error: ${e.message}`,
  );
  check(
    'read_file through a symlink cannot read the database',
    !viaLink.includes('database-contents'),
    `${JSON.stringify(link)} ${viaLink}`,
  );
  const writeScript = await toolDefinitions.write_file.execute!(
    { path: 'scripts/process/probe.sh', content: 'x' } as never,
    ctx,
  ).then(
    (r) => JSON.stringify(r),
    (e: Error) => `error: ${e.message}`,
  );
  check('write_file cannot change scripts', writeScript.startsWith('error:'), writeScript);
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exit(failed.length ? 1 : 0);
