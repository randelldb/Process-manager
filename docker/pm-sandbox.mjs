// Sandbox helper. Runs as root (started by the `app` user through sudo, nothing else allowed).
// Reads one JSON header line from stdin: { runId, argv, env, timeoutMs }, then pipes the rest of
// stdin to the command. The command runs:
//   - as a per-run UID in the `runner` group (no supplementary groups, no capabilities,
//     no_new_privs), so it cannot read the database, the server environment or other runs;
//   - in /data/runs/<runId>/workspace (created on first use, mode 0700, owned by that UID);
//   - with a clean environment: PATH, HOME, TMPDIR, LANG plus the given variables;
//   - with a time-out (exit code 124) and process / file size limits.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chownSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DATA_DIR = '/data';
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const RESERVED_ENV = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'LD_PRELOAD', 'LD_LIBRARY_PATH']);
const MAX_HEADER = 1024 * 1024;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;

function fail(message) {
  process.stderr.write(`pm-sandbox: ${message}\n`);
  process.exit(126);
}

function lookupId(file, name) {
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((l) => l.split(':')[0] === name);
  if (!line) fail(`${name} not found in ${file}`);
  return Number(line.split(':')[2]);
}

function ensureDir(path, mode, uid, gid) {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory() || st.isSymbolicLink()) fail(`${path} is not a directory`);
    if (st.uid !== uid) fail(`${path} has an unexpected owner`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    mkdirSync(path, { mode });
    chownSync(path, uid, gid);
  }
}

function start(header, rest) {
  let req;
  try {
    req = JSON.parse(header);
  } catch {
    fail('invalid header');
  }
  const { runId, argv, env = {}, timeoutMs } = req;
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) fail('invalid run id');
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string'))
    fail('invalid argv');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS)
    fail('invalid timeout');
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k) || RESERVED_ENV.has(k) || k.startsWith('LD_') || typeof v !== 'string') {
      fail(`invalid environment variable ${k}`);
    }
  }

  const appUid = lookupId('/etc/passwd', 'app');
  const appGid = lookupId('/etc/group', 'app');
  const runnerGid = lookupId('/etc/group', 'runner');
  // A stable UID per run, far above system and normal user ranges.
  const uid = 100_000 + parseInt(createHash('sha256').update(runId).digest('hex').slice(0, 7), 16);

  const runDir = join(DATA_DIR, 'runs', runId);
  const workspace = join(runDir, 'workspace');
  ensureDir(join(DATA_DIR, 'runs'), 0o711, appUid, appGid);
  ensureDir(runDir, 0o711, appUid, appGid);
  ensureDir(workspace, 0o700, uid, runnerGid);
  ensureDir(join(workspace, '.tmp'), 0o700, uid, runnerGid);

  const child = spawn(
    'prlimit',
    [
      '--nproc=256',
      '--fsize=2147483648',
      '--',
      'setpriv',
      `--reuid=${uid}`,
      `--regid=${runnerGid}`,
      '--clear-groups',
      '--no-new-privs',
      '--inh-caps=-all',
      '--bounding-set=-all',
      '--',
      ...argv,
    ],
    {
      cwd: workspace,
      env: {
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: workspace,
        TMPDIR: join(workspace, '.tmp'),
        LANG: 'C.UTF-8',
        ...env,
      },
      stdio: ['pipe', 'inherit', 'inherit'],
      detached: true,
    },
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }, timeoutMs);
  child.on('error', (err) => fail(err.message));
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    if (timedOut) process.exit(124);
    process.exit(code ?? (signal ? 128 + 9 : 1));
  });
  child.stdin.on('error', () => {});
  if (rest.length) child.stdin.write(rest);
  process.stdin.pipe(child.stdin);
}

let buffer = Buffer.alloc(0);
const onData = (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  const nl = buffer.indexOf(10);
  if (nl === -1) {
    if (buffer.length > MAX_HEADER) fail('header too large');
    return;
  }
  process.stdin.off('data', onData);
  process.stdin.pause();
  start(buffer.subarray(0, nl).toString('utf8'), buffer.subarray(nl + 1));
};
process.stdin.on('data', onData);
process.stdin.on('end', () => {
  if (buffer.indexOf(10) === -1) fail('missing header');
});
