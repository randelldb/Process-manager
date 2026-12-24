import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

/**
 * Runs the sandbox self-test inside the Docker image (fresh volume). Needs Docker and a built
 * image: `docker compose build && PM_DOCKER_TESTS=1 pnpm test`.
 */
describe.skipIf(!process.env.PM_DOCKER_TESTS)('sandbox in Docker', () => {
  it('keeps agent commands away from the database, secrets and other runs', () => {
    let output: string;
    try {
      output = execFileSync(
        'docker',
        [
          'run',
          '--rm',
          '-e',
          'ADMIN_USERNAME=x',
          '-e',
          'ADMIN_PASSWORD=y',
          '-e',
          `SESSION_SECRET=${'s'.repeat(40)}`,
          '-e',
          'MASTER_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
          'process-manager:latest',
          'node',
          '--import',
          'tsx',
          'src/sandbox-selftest.ts',
        ],
        { encoding: 'utf8', timeout: 120_000 },
      );
    } catch (err) {
      output = (err as { stdout?: string }).stdout ?? String(err);
    }
    const report = JSON.parse(output.slice(output.indexOf('{'))) as {
      ok: boolean;
      results: { check: string; ok: boolean; detail?: string }[];
    };
    expect(report.results.filter((r) => !r.ok)).toEqual([]);
    expect(report.results.length).toBeGreaterThan(15);
  }, 180_000);
});
