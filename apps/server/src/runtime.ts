import { join } from 'node:path';
import { type Db, openDatabase } from '@pm/db';
import { createEngine, type Engine, Sandbox } from '@pm/engine';
import { createApp, createServices } from './app.ts';
import { RunBus } from './bus.ts';
import type { Config } from './config.ts';
import { AssistantService } from './assistant/assistant.ts';
import { MemoryService } from './assistant/memory.ts';
import { logger } from './logger.ts';
import { imapConnector, type MailboxConnector, MailManager } from './mail/listener.ts';
import { Worker } from './worker.ts';

/** Wires database, services, engine, worker and HTTP app together. */
export function createRuntime(
  config: Config,
  opts: { db?: Db; pollMs?: number; mailConnector?: MailboxConnector } = {},
) {
  const db = opts.db ?? openDatabase(config.dbFile);
  const bus = new RunBus();
  // The worker, engine and mail manager are created below; the hooks only run after startup.
  const services = createServices(config, db, {
    onRunQueued: () => worker.kick(),
    route: async (message, processes) => {
      const connection = services.settings.llmConnection();
      if (!connection) throw new Error('The AI provider is not configured');
      const instructions = await services.router.instructions();
      return engine.routeMessage(connection, message, processes, instructions);
    },
    triggerStatus: (id) => mail.status(id),
  });

  const sandbox = new Sandbox({
    dataDir: config.dataDir,
    mode: config.runnerUser ? 'sudo' : 'direct',
  });
  if (!config.runnerUser) {
    logger.warn('RUNNER_USER is empty: agent commands run WITHOUT isolation (development only)');
  }

  const engine: Engine = createEngine({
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
  const mail: MailManager = new MailManager({
    triggers: () => services.triggers,
    inbound: () => services.inbound,
    connector: opts.mailConnector ?? imapConnector,
  });
  const memory = new MemoryService(db, join(config.dataDir, 'memory'));
  const assistant = new AssistantService(db, services, memory, engine);
  const app = createApp({
    config,
    db,
    services,
    engine,
    bus,
    mail,
    assistant,
    onRunQueued: () => worker.kick(),
  });
  return { db, bus, services, engine, worker, app, sandbox, mail, memory, assistant };
}

export type Runtime = ReturnType<typeof createRuntime>;
