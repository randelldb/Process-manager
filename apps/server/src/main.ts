import { serve } from '@hono/node-server';
import { loadConfig } from './config.ts';
import { logger } from './logger.ts';
import { createRuntime } from './runtime.ts';

async function main() {
  const config = loadConfig();
  const runtime = createRuntime(config);
  logger.info({ dbFile: config.dbFile }, 'Database ready');
  await runtime.memory.init();
  await runtime.services.router.init();
  runtime.worker.start();
  await runtime.mail.reload();

  const server = serve({ fetch: runtime.app.fetch, port: config.port }, (info) => {
    logger.info({ port: info.port }, 'Process Manager listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'Shutting down');
    runtime.worker.stop();
    void runtime.mail.stopAll();
    server.close();
    runtime.db.$client.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start');
  process.exit(1);
});
