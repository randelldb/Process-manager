import { join } from 'node:path';
import { z } from 'zod';

const envSchema = z
  .object({
    ADMIN_USERNAME: z.string().min(1),
    ADMIN_PASSWORD: z.string().min(1).optional(),
    ADMIN_PASSWORD_HASH: z.string().startsWith('$argon2').optional(),
    SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
    MASTER_KEY: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'MASTER_KEY must be 32 bytes, base64'),
    DATA_DIR: z.string().default('/data'),
    PORT: z.coerce.number().int().positive().default(3000),
    /** Name of the OS user that runs agent commands. Empty disables user switching (dev only). */
    RUNNER_USER: z.string().default('runner'),
    LOG_LEVEL: z.string().default('info'),
    WEB_DIST: z.string().optional(),
  })
  .refine((v) => v.ADMIN_PASSWORD || v.ADMIN_PASSWORD_HASH, {
    message: 'Set ADMIN_PASSWORD or ADMIN_PASSWORD_HASH',
  });

export type Config = {
  adminUsername: string;
  adminPassword?: string;
  adminPasswordHash?: string;
  sessionSecret: string;
  masterKey: Buffer;
  dataDir: string;
  dbFile: string;
  port: number;
  runnerUser: string;
  logLevel: string;
  webDist?: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`);
    throw new Error(`Invalid configuration:\n  ${problems.join('\n  ')}`);
  }
  const e = parsed.data;
  return {
    adminUsername: e.ADMIN_USERNAME,
    adminPassword: e.ADMIN_PASSWORD,
    adminPasswordHash: e.ADMIN_PASSWORD_HASH,
    sessionSecret: e.SESSION_SECRET,
    masterKey: Buffer.from(e.MASTER_KEY, 'base64'),
    dataDir: e.DATA_DIR,
    dbFile: join(e.DATA_DIR, 'db', 'app.sqlite'),
    port: e.PORT,
    runnerUser: e.RUNNER_USER,
    logLevel: e.LOG_LEVEL,
    webDist: e.WEB_DIST,
  };
}
