import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import type { Db } from '@pm/db';
import type { Engine } from '@pm/engine';
import { requireAuth } from './auth.ts';
import type { RunBus } from './bus.ts';
import type { Config } from './config.ts';
import { logger } from './logger.ts';
import { authRoutes } from './routes/auth.ts';
import { processRoutes, scriptRoutes, skillRoutes, toolRoutes } from './routes/library.ts';
import type { AssistantService } from './assistant/assistant.ts';
import { assistantRoutes } from './routes/assistant.ts';
import { humanRoutes } from './routes/human.ts';
import { inboundRoutes, triggerRoutes } from './routes/mail.ts';
import { InboundService, type Router } from './mail/inbound.ts';
import { processRunRoutes, runRoutes } from './routes/runs.ts';
import { secretRoutes } from './routes/secrets.ts';
import { routerRoutes } from './routes/router.ts';
import { settingsRoutes } from './routes/settings.ts';
import { HttpError } from './services/errors.ts';
import { ProcessesService } from './services/processes.ts';
import { RouterService } from './services/router.ts';
import { RunsService } from './services/runs.ts';
import { ScriptsService } from './services/scripts.ts';
import { SecretsService } from './services/secrets.ts';
import { SettingsService } from './services/settings.ts';
import { SkillsService } from './services/skills.ts';
import { TriggersService } from './services/triggers.ts';
import type { TriggerConnectionState } from '@pm/shared';

/** What the HTTP layer needs from the engine package. */
export type EngineApi = Pick<Engine, 'testConnection'> & {
  runs: Pick<Engine['runs'], 'answerHumanRequest'>;
};

export type Services = {
  secrets: SecretsService;
  settings: SettingsService;
  skills: SkillsService;
  scripts: ScriptsService;
  processes: ProcessesService;
  runs: RunsService;
  triggers: TriggersService;
  inbound: InboundService;
  router: RouterService;
};

export type AppDeps = {
  config: Config;
  db: Db;
  services: Services;
  engine: EngineApi;
  bus: RunBus;
  /** Wakes the worker after a run was queued. */
  onRunQueued: (runId: string) => void;
  /** Restarts mail listeners after trigger changes. */
  mail: { reload(): Promise<void> };
  assistant: AssistantService;
};

export type ServiceHooks = {
  onRunQueued?: (runId: string) => void;
  route?: Router;
  triggerStatus?: (triggerId: string) => TriggerConnectionState;
};

export function createServices(config: Config, db: Db, hooks: ServiceHooks = {}): Services {
  const secrets = new SecretsService(db, config.masterKey);
  const settings = new SettingsService(db, secrets);
  const skills = new SkillsService(join(config.dataDir, 'skills'));
  // Scripts need process names for labels; processes delete their scripts.
  const scripts: ScriptsService = new ScriptsService(
    join(config.dataDir, 'scripts'),
    (id): string | undefined => processes.name(id),
  );
  const processes: ProcessesService = new ProcessesService(db, skills, scripts);
  const runs = new RunsService(db, processes, hooks.onRunQueued ?? (() => {}));
  const triggers = new TriggersService(
    db,
    secrets,
    hooks.triggerStatus ?? (() => ({ state: 'connecting' })),
  );
  const inbound = new InboundService(db, {
    processes,
    runs,
    settings,
    route: hooks.route ?? (async () => ({ processId: null, reason: 'Routing is not available' })),
  });
  const router = new RouterService(join(config.dataDir, 'router'));
  return { secrets, settings, skills, scripts, processes, runs, triggers, inbound, router };
}

export function createApp(deps: AppDeps) {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json({ error: err.message, details: err.details }, err.status);
    }
    logger.error({ err, path: c.req.path }, 'Unhandled error');
    return c.json({ error: 'Internal server error' }, 500);
  });

  const api = new Hono();
  // One structured log line per API request (not for health checks).
  api.use(async (c, next) => {
    const started = Date.now();
    await next();
    if (c.req.path === '/api/health') return;
    logger.info(
      { method: c.req.method, path: c.req.path, status: c.res.status, ms: Date.now() - started },
      'request',
    );
  });
  // Blocks cross-site form posts; together with SameSite=Lax cookies this covers CSRF.
  api.use(csrf());
  api.get('/health', (c) => c.json({ ok: true }));
  api.route('/auth', authRoutes(deps));

  const protectedApi = new Hono();
  protectedApi.use(requireAuth(deps.config));
  protectedApi.route('/secrets', secretRoutes(deps));
  protectedApi.route('/settings', settingsRoutes(deps));
  protectedApi.route('/router', routerRoutes(deps));
  protectedApi.route('/skills', skillRoutes(deps));
  protectedApi.route('/scripts', scriptRoutes(deps));
  protectedApi.route('/processes', processRunRoutes(deps));
  protectedApi.route('/processes', processRoutes(deps));
  protectedApi.route('/runs', runRoutes(deps));
  protectedApi.route('/human-requests', humanRoutes(deps));
  protectedApi.route('/triggers', triggerRoutes(deps));
  protectedApi.route('/inbound', inboundRoutes(deps));
  protectedApi.route('/assistant', assistantRoutes(deps));
  protectedApi.route('/tools', toolRoutes());
  api.route('/', protectedApi);

  api.all('*', (c) => c.json({ error: 'Not found' }, 404));
  app.route('/api', api);

  // Serve the built web app (production). In development Vite serves it.
  const webDist = deps.config.webDist;
  if (webDist) {
    app.use('/*', serveStatic({ root: webDist }));
    // Single-page app fallback.
    app.get('*', async (c) => c.html(await readFile(join(webDist, 'index.html'), 'utf8')));
  }

  return app;
}
