import { join } from 'node:path';
import { type Db, openDatabase } from '@pm/db';
import { createEngine, Sandbox } from '@pm/engine';
import { createApp, createServices } from './app.ts';
import { RunBus } from './bus.ts';
import type { Config } from './config.ts';
import { logger } from './logger.ts';
import { Worker } from './worker.ts';

/** Wires database, services, engine, worker and HTTP app together. */
export function createRuntime(config: Config, opts: { db?: Db; pollMs?: number } = {}) {
  const db = opts.db ?? openDatabase(config.dbFile);
  const bus = new RunBus();
  // The worker is created below; runs are only queued after startup.
  const services = createServices(config, db, () => worker.kick());

  const sandbox = new Sandbox({
    dataDir: config.dataDir,
    mode: config.runnerUser ? 'sudo' : 'direct',
  });
  if (!config.runnerUser) {
    logger.warn('RUNNER_USER is empty: agent commands run WITHOUT isolation (development only)');
  }

  const engine = createEngine({
    db,
    sandbox,
    scriptsDir: join(config.dataDir, 'scripts'),
    skills: { list: () => services.skills.list(), raw: (name) => services.skills.raw(name) },
    llmConnection: () => services.settings.llmConnection(),
    webSearch: () => services.settings.webSearchConnection(),
    systemPrompt: () => services.settings.getSystemPrompt(),
    limits: () => services.settings.getLimits(),
    cost: (i, o) => services.settings.cost(i, o),
    secretsEnv: (processId) => services.secrets.envForProcess(processId),
    publish: (push) => bus.publish(push),
    log: {
      info: (obj, msg) => logger.info(obj, msg),
      error: (obj, msg) => logger.error(obj, msg),
    },
  });
  const worker: Worker = new Worker(engine.runs, () => services.runs.queuedIds(), 3, opts.pollMs);
  const app = createApp({ config, db, services, engine, bus, onRunQueued: () => worker.kick() });
  return { db, bus, services, engine, worker, app, sandbox };
}

export type Runtime = ReturnType<typeof createRuntime>;
