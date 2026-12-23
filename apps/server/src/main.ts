import { serve } from '@hono/node-server';
import { openDatabase } from '@pm/db';
import { createEngine } from '@pm/engine';
import { createApp, createServices } from './app.ts';
import { loadConfig } from './config.ts';
import { logger } from './logger.ts';

async function main() {
  const config = loadConfig();
  const db = openDatabase(config.dbFile);
  logger.info({ dbFile: config.dbFile }, 'Database ready');

  const services = createServices(config, db);
  const engine = createEngine();
  const app = createApp({ config, db, services, engine });

  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    logger.info({ port: info.port }, 'Process Manager listening');
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, 'Shutting down');
    server.close();
    db.$client.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Failed to start');
  process.exit(1);
});
