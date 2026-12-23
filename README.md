# Process Manager

A self-hosted, always-on application in which AI agents carry out **processes**: predefined
workflows made of **steps**. A trigger (an incoming e-mail) starts a process; the agent works
through the steps with skills, scripts and tools, and can pause to ask a human.

See [`docs/decisions.md`](docs/decisions.md) for design decisions.

## Status

| Phase | Scope                                                            | State |
| ----- | ---------------------------------------------------------------- | ----- |
| 1     | Foundation: auth, database, secrets, settings, app shell, Docker | done  |
| 2     | Skills, scripts and processes (management)                       | –     |
| 3     | Run engine                                                       | –     |
| 4     | Human in the loop                                                | –     |
| 5     | E-mail trigger and routing                                       | –     |
| 6     | Assistant                                                        | –     |
| 7     | Software approval end-to-end and hardening                       | –     |

## Quick start (Docker)

```sh
cp .env.example .env
# Fill in SESSION_SECRET and MASTER_KEY:
#   openssl rand -base64 48   # SESSION_SECRET
#   openssl rand -base64 32   # MASTER_KEY
# and set ADMIN_PASSWORD.
docker compose up -d --build
```

Open http://localhost:3000 and log in. If port 3000 is taken on your machine, use another host
port: `PM_PORT=3100 docker compose up -d`.

Then, in **Settings**:

1. **AI provider**: base URL (e.g. `https://api.mistral.ai/v1`), model (e.g.
   `mistral-medium-latest`), API key and token prices. Click **Test connection**.
2. **Web search**: Tavily or Brave, with an API key.
3. **Secrets**: values that processes may use as environment variables.
4. **E-mail triggers**: an IMAP mailbox (host, port, TLS, username, password, folder) and the
   allowed senders (addresses or domains). New mail from allowed senders is routed to the process
   whose description fits best; other mail shows up in the Inbox as _unrecognized_. Mail that
   was already in the mailbox before the trigger first connected is ignored.

## Configuration (`.env`)

| Variable              | Required     | Purpose                                                                                  |
| --------------------- | ------------ | ---------------------------------------------------------------------------------------- |
| `ADMIN_USERNAME`      | yes          | Login username                                                                           |
| `ADMIN_PASSWORD`      | one of these | Login password                                                                           |
| `ADMIN_PASSWORD_HASH` | one of these | argon2 hash; takes precedence. Generate: `pnpm --filter @pm/server hash-password`        |
| `SESSION_SECRET`      | yes          | Signs the session cookie, ≥ 32 characters                                                |
| `MASTER_KEY`          | yes          | 32 bytes, base64. Encrypts secrets. **Keep a copy**: without it, stored secrets are lost |
| `DATA_DIR`            | no           | Defaults to `/data`                                                                      |
| `PORT`                | no           | HTTP port inside the container, defaults to `3000`                                       |
| `LOG_LEVEL`           | no           | `info` (default), `debug`, …                                                             |

Everything else (LLM endpoint, web search key, limits, secrets) is configured in the UI and
stored in the database.

## Local development

Requirements: Node.js ≥ 22.13 and pnpm 10.

```sh
pnpm install
cp .env.example .env        # fill it in; for local dev also set DATA_DIR, e.g. DATA_DIR=./data
pnpm dev                    # server on :3000 (tsx watch), web on :5173 (Vite, proxies /api)
```

Open http://localhost:5173.

In local development there is no `runner` user. Add `RUNNER_USER=` (empty) to `.env`; agent
commands then run as your own user. This is for development only. The isolation guarantees
apply in Docker.

| Command            | What it does                                                              |
| ------------------ | ------------------------------------------------------------------------- |
| `pnpm test`        | Unit and API tests (Vitest)                                               |
| `pnpm typecheck`   | TypeScript in every package                                               |
| `pnpm lint`        | ESLint (also enforces that only `packages/engine` imports Mastra)         |
| `pnpm format`      | Prettier                                                                  |
| `pnpm db:generate` | Create a new Drizzle migration after changing `packages/db/src/schema.ts` |

Migrations run automatically when the server starts.

## Repository layout

```
apps/server      Hono API, SSE, worker, mail listener; serves the built web app
apps/web         React + Vite + shadcn/ui frontend
packages/engine  The only package that uses Mastra: model, run engine, tools, assistant
packages/db      Drizzle schema, migrations, database setup
packages/shared  Shared zod schemas and types (API contracts)
docker/          Entrypoint, sudoers and sandbox helper for the image
```

## Data and backups

All state lives in the `/data` volume:

```
/data/db/app.sqlite       database (processes, runs, encrypted secrets, settings)
/data/skills/<name>/      skills (SKILL.md)
/data/scripts/            scripts (global/ and per process)
/data/memory/             assistant memory
/data/runs/<id>/workspace working directory per run
```

To back up, stop the container and copy the volume:

```sh
docker compose stop
docker run --rm -v process-manager_pm-data:/data -v "$PWD":/backup busybox \
  tar czf /backup/pm-data-$(date +%F).tgz -C /data .
docker compose start
```

Keep `MASTER_KEY` with the backup (but not in the same place); secrets cannot be decrypted
without it.
