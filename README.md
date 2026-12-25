# Process Manager

A self-hosted, always-on application in which AI agents carry out **processes**: predefined
workflows made of **steps**. An incoming e-mail starts a process; the agent works through the
steps with skills, scripts and tools, and can pause to ask you a question or for approval. A
built-in **assistant** creates skills, scripts and processes from a prompt.

See [`docs/decisions.md`](docs/decisions.md) for design decisions.

## Status

All seven MVP phases are built: foundation, skills/scripts/processes, run engine, human in the
loop, e-mail trigger and routing, assistant, and the software approval scenario with hardening.

## Quick start (Docker)

You need Docker with Compose, an API key for an OpenAI-compatible LLM endpoint (for example
Mistral), and optionally an IMAP mailbox. Web search works without a key (keyless ring); a
Tavily or Brave Search key is optional.

```sh
cp .env.example .env
# Edit .env:
#   ADMIN_PASSWORD   your login password
#   SESSION_SECRET   openssl rand -base64 48
#   MASTER_KEY       openssl rand -base64 32   (keep a copy; it decrypts your secrets)
docker compose up -d --build
```

Open http://localhost:3000 and log in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`. If port 3000 is
already in use on your machine, pick another host port: `PM_PORT=3100 docker compose up -d`.

### 1. Configure (Settings)

1. **AI provider**: base URL, model, API key and the price per 1M input/output tokens (used for
   the cost figures). Click **Test connection**; you should see a short reply.
   - Mistral: base URL `https://api.mistral.ai/v1`, model e.g. `mistral-medium-latest`.
   - Any other OpenAI-compatible endpoint works the same way. The model must support tool calls.
2. **Web search** (used by the `web_search` tool). Two options:
   - **Keyless ring** (default, no API key): rotates over the free tiers of Exa, Parallel,
     Firecrawl and Keenable. When one is rate limited or unavailable, the search moves on to the
     next. Free tiers come without guarantees.
   - **Your own provider**: turn the keyless ring off and enter a Tavily or Brave Search API key.
3. **Run limits**: the maximum number of tool calls and tokens per run. A run that goes over a
   limit fails.
4. **E-mail triggers** → **Add mailbox**: IMAP host, port (993 with TLS), username, password,
   folder (`INBOX`) and **allowed senders**: one address or domain per line, e.g. `company.com`.
   Mail from anyone else is rejected and never shown to the AI. The status turns _connected_
   when the mailbox is reachable. Mail that was already in the mailbox before the trigger first
   connected is ignored. For Gmail or Microsoft 365, use an app password and make sure IMAP is
   enabled for the account.
5. **Secrets** (optional): values a process may use as environment variables, e.g.
   `GITHUB_TOKEN`. Link them to a process in the process editor. Values can never be read back.

### 2. Create the software approval process with the assistant

Open **Assistant** and send:

> Set up a software approval process: research the software (vendor, licence, pricing, security
> track record, data processing, alternatives) with web search, then an assessment with a
> recommendation (approve / reject / needs more info) that I must approve, then write the final
> result including my decision to a markdown file.

The assistant creates the process and shows a link to it. Open it and check the steps:
_Research_ (`web_search`, `fetch_url`), _Assessment_ (**requires human approval**) and
_Finalize_ (`write_file`). Adjust anything you like and save. You can also try it straight away
with **Run now**.

### 3. Run it from an e-mail

1. Send an e-mail from an allowed sender to the mailbox, e.g. subject
   _Software approval for Notion_.
2. Within seconds the mail appears in **Inbox** as _routed_, and a run starts. Open it from
   **Runs** to follow the steps, tool calls, tokens and cost live.
3. After the Assessment step the run waits for you: the **Inbox** badge shows a number, and the
   run page shows the assessment with **Approve** / **Reject** and a comment field.
4. After you approve, the run continues with Finalize and ends as **done**.

Mail that matches no process is listed in **Inbox** as _unrecognized_: choose a process and
**Start run**, or **Dismiss** it. A failed run can be started again with **Restart run**.

## How it works

- **Routing**: an e-mail from an allowed sender first goes to the **router**, which chooses one
  enabled process (or none) based on the process names and descriptions. Its instructions are a
  markdown file, `/data/router/ROUTER.md`, which you can read and edit on the **Router** page.
  Fixed safety rules (the e-mail is untrusted data; only existing process ids) are always added.
- **Processes** have a description (the router reads it to match incoming e-mail) and ordered
  **steps**. Each step has instructions, optional skills, the tools it may use, and an optional
  approval moment.
- **Steps form a flow** from top to bottom. In the process editor, click a step to edit it, use +
  below a step to add the next one and + beside it for a step that runs at the same time, and drag
  from one step to another to make it wait. A step starts when the steps above it that point to it
  are done; a step that waits for several steps gets all their results. If one step fails, the
  others stop and the run fails.
- A **run** follows the flow: a step continues the conversation of the step before it, so it sees
  the e-mail and everything earlier steps on its path
  did. A step ends when the agent calls `complete_step`. The agent can ask you a question with
  `ask_human`; the run then waits (also across restarts) until you answer.
- **Skills** are folders in `/data/skills/<name>/SKILL.md` (Agent Skills format), shared by all
  processes. **Scripts** live in `/data/scripts/global/` or `/data/scripts/<process-id>/`.
- **Tools**: `bash`, `read_file`, `write_file`, `list_files`, `run_script`, `web_search`,
  `fetch_url`, `read_skill`, `ask_human`, `complete_step`.
- **Safety**: e-mail content is passed to the agent as untrusted data inside `<email>` tags.
  Commands run in a sandbox: as a separate user per run, in the run's own workspace, with a clean
  environment that contains only the secrets linked to the process, with time-outs and output
  limits. Agent commands cannot read the database, the server's environment or other runs.
- **No automatic retries**: any error fails the run; restart it by hand.
- The **assistant** has a long-term memory (markdown files in `/data/memory`, full-text search).
  It cannot start runs, run commands or see secret values.

## Configuration (`.env`)

| Variable              | Required     | Purpose                                                                                                           |
| --------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------- |
| `ADMIN_USERNAME`      | yes          | Login username                                                                                                    |
| `ADMIN_PASSWORD`      | one of these | Login password                                                                                                    |
| `ADMIN_PASSWORD_HASH` | one of these | argon2 hash; takes precedence. Generate: `docker compose run --rm -it app node --import tsx src/hash-password.ts` |
| `SESSION_SECRET`      | yes          | Signs the session cookie, at least 32 characters                                                                  |
| `MASTER_KEY`          | yes          | 32 bytes, base64. Encrypts secrets. **Keep a copy**: without it, secrets are lost                                 |
| `DATA_DIR`            | no           | Defaults to `/data`                                                                                               |
| `PORT`                | no           | HTTP port inside the container, defaults to `3000`                                                                |
| `LOG_LEVEL`           | no           | `info` (default), `debug`, `warn`, …                                                                              |

Everything else (LLM endpoint, web search key, limits, mailboxes, secrets) is configured in the
UI and stored in the database. The host port is set with `PM_PORT` (default `3000`) when you run
`docker compose`.

The server logs JSON lines to stdout (`docker compose logs -f`), one line per API request plus
run, mail and error events. Secret values are never logged.

## Data and backups

All state lives in the `pm-data` volume, mounted at `/data`:

```
/data/db/app.sqlite         database (processes, runs, encrypted secrets, settings)
/data/skills/<name>/        skills (SKILL.md and extra files)
/data/scripts/              scripts (global/ and one folder per process)
/data/memory/               assistant memory (markdown)
/data/router/ROUTER.md      router instructions (markdown)
/data/runs/<id>/workspace   working directory per run
```

To make a backup, stop the app and copy the whole volume:

```sh
docker compose stop
docker run --rm -v process-manager_pm-data:/data -v "$PWD":/backup busybox \
  tar czf /backup/pm-data-$(date +%F).tgz -C /data .
docker compose start
```

To restore, stop the app, extract the archive into the (empty) volume and start again:

```sh
docker compose stop
docker run --rm -v process-manager_pm-data:/data -v "$PWD":/backup busybox \
  sh -c 'rm -rf /data/* && tar xzf /backup/pm-data-YYYY-MM-DD.tgz -C /data'
docker compose start
```

Keep `MASTER_KEY` safe but separate from the backup: the secrets in the database can only be
decrypted with it. The volume name is `<project>_pm-data`; check it with `docker volume ls`.

## Local development

Requirements: Node.js 22.13 or later and pnpm 10.

```sh
pnpm install
cp .env.example .env    # fill it in, and add for local development:
                        #   DATA_DIR=/absolute/path/to/a/data/folder
                        #   RUNNER_USER=
pnpm dev                # server on :3000 (tsx watch), web on :5173 (Vite, proxies /api)
```

Open http://localhost:5173. With `RUNNER_USER` empty, agent commands run as your own user without
isolation (the server logs a warning). This is for development only; the sandbox needs the Docker
image.

| Command                                                             | What it does                                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `pnpm test`                                                         | Unit, API, run engine, mail and assistant tests (Vitest, with a scripted fake LLM) |
| `pnpm test:docker`                                                  | Builds the image and checks the agent sandbox inside it (26 checks)                |
| `PM_IMAP_TESTS=1 pnpm vitest run apps/server/src/mail.imap.test.ts` | E-mail trigger against a real IMAP server (GreenMail, see the test file)           |
| `pnpm typecheck`                                                    | TypeScript in every package                                                        |
| `pnpm lint`                                                         | ESLint (also enforces that only `packages/engine` imports Mastra)                  |
| `pnpm format`                                                       | Prettier                                                                           |
| `pnpm db:generate`                                                  | Create a Drizzle migration after changing `packages/db/src/schema.ts`              |

Migrations run automatically when the server starts.

## Repository layout

```
apps/server      Hono API, SSE, worker, mail listener, assistant; serves the built web app
apps/web         React + Vite + shadcn/ui frontend
packages/engine  The only package that uses Mastra: model, run engine, tools, sandbox client, router
packages/db      Drizzle schema and migrations
packages/shared  Shared zod schemas and types (API contracts)
docker/          Entrypoint, sudoers and the sandbox helper
docs/            Design decisions
```
