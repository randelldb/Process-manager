import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Runs agent commands.
 *
 * - `sudo` mode (Docker): the command goes through the root helper `pm-sandbox` (see
 *   docker/pm-sandbox.mjs), which runs it under a per-run UID in the `runner` group, in the run
 *   workspace, with a clean environment. That UID cannot read the database, the server's
 *   environment or other runs' workspaces.
 * - `direct` mode (local development only): the command runs as the current user with a clean
 *   environment. There is no isolation.
 */
export type SandboxConfig = {
  dataDir: string;
  mode: 'sudo' | 'direct';
  /** Path of the helper for sudo mode. */
  helper?: string;
};

export type ExecRequest = {
  runId: string;
  argv: string[];
  /** Extra environment variables (the process secrets). Nothing else is inherited. */
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  /** Per stream (stdout, stderr). */
  maxOutputBytes: number;
};

export type ExecResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
};

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const BASE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export class Sandbox {
  constructor(readonly config: SandboxConfig) {}

  workspace(runId: string): string {
    if (!RUN_ID.test(runId)) throw new Error('Invalid run id');
    return join(this.config.dataDir, 'runs', runId, 'workspace');
  }

  async exec(req: ExecRequest): Promise<ExecResult> {
    const env = req.env ?? {};
    for (const key of Object.keys(env)) {
      if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
    }
    if (req.argv.length === 0) throw new Error('Empty command');
    const workspace = this.workspace(req.runId);

    if (this.config.mode === 'sudo') {
      const header = JSON.stringify({
        runId: req.runId,
        argv: req.argv,
        env,
        timeoutMs: req.timeoutMs,
      });
      return collect(
        spawn('sudo', ['-n', this.config.helper ?? '/usr/local/bin/pm-sandbox'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { PATH: BASE_PATH },
        }),
        `${header}\n${req.stdin ?? ''}`,
        req,
        // The helper enforces the time-out itself; this is a safety net.
        req.timeoutMs + 5_000,
      );
    }

    await mkdir(join(workspace, '.tmp'), { recursive: true });
    const child = spawn(req.argv[0]!, req.argv.slice(1), {
      cwd: workspace,
      env: {
        PATH: process.env.PATH ?? BASE_PATH,
        HOME: workspace,
        TMPDIR: join(workspace, '.tmp'),
        LANG: 'C.UTF-8',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    return collect(child, req.stdin ?? '', req, req.timeoutMs);
  }
}

function collect(
  child: ReturnType<typeof spawn>,
  stdin: string,
  req: ExecRequest,
  timeoutMs: number,
): Promise<ExecResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const out = { stdout: [] as Buffer[], stderr: [] as Buffer[], stdoutLen: 0, stderrLen: 0 };
    let truncated = false;
    let timedOut = false;
    const take = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const lenKey = stream === 'stdout' ? 'stdoutLen' : 'stderrLen';
      const room = req.maxOutputBytes - out[lenKey];
      if (room <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length > room) truncated = true;
      const part = chunk.subarray(0, room);
      out[stream].push(part);
      out[lenKey] += part.length;
    };
    child.stdout!.on('data', take('stdout'));
    child.stderr!.on('data', take('stderr'));
    const kill = () => {
      try {
        // Kill the whole process group (direct mode spawns detached).
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // The helper reports its own time-out with exit code 124.
      if (code === 124 && child.spawnfile === 'sudo') timedOut = true;
      resolve({
        exitCode: timedOut ? null : code,
        stdout: Buffer.concat(out.stdout).toString('utf8'),
        stderr: Buffer.concat(out.stderr).toString('utf8'),
        timedOut,
        truncated,
        durationMs: Date.now() - started,
      });
    });
    child.stdin!.on('error', () => {
      // The command may exit without reading its input.
    });
    child.stdin!.end(stdin);
  });
}
