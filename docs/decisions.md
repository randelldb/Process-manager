# Decisions

Choices made during the build that are not spelled out in the implementation instructions, or
that deviate from them. Newest at the bottom of each phase.

## Phase 1

- **Versions.** Every dependency is pinned exactly (`.npmrc` has `save-exact=true`). Versions were
  chosen from releases at least two weeks old on 2026-12-23.
- **TypeScript 6.0.3, not 7.x.** typescript-eslint 8.75 supports TypeScript `<6.1`.
- **Hono 4.x, not 5.x.** Mastra 1.87 depends on Hono `^4.13`; one major keeps a single copy.
- **Node.** Docker uses `node:24-bookworm-slim` (Active LTS). Mastra needs Node ≥ 22.13, so
  `engines` is `>=22.13.0` for local development.
- **Running TypeScript.** The server runs from source with `tsx` (`node --import tsx`), in
  development and in Docker. No separate build step for the server and packages; the web app is
  built with Vite and served by the server.
- **Mastra telemetry off.** `MASTRA_TELEMETRY_DISABLED=1` is set in the engine package and in
  the image.
- **Mastra isolation is enforced by ESLint.** `no-restricted-imports` forbids `@mastra/*`
  everywhere except `packages/engine`.
- **Sessions are stateless.** The session cookie is HMAC-signed by Hono (`SESSION_SECRET`),
  contains the username and an expiry (7 days), and is `HttpOnly` and `SameSite=Lax`. Logout
  clears the cookie; there is no server-side revocation list (single admin user). Changing
  `SESSION_SECRET` invalidates every session.
- **CSRF.** Hono's `csrf()` middleware (Origin check) on `/api`, plus `SameSite=Lax` cookies.
- **Login throttling.** In memory: after 5 failures, exponential back-off up to 5 minutes.
- **Password hash.** `ADMIN_PASSWORD_HASH` accepts argon2 (`@node-rs/argon2`, prebuilt binaries)
  only, not bcrypt. Generate it with `pnpm --filter @pm/server hash-password`.
- **System secrets.** The LLM API key and the web search key are stored in the `secrets` table
  with `system = true`. They are hidden from the secrets list and cannot be linked to processes.
- **Secret encryption.** AES-256-GCM, 12-byte random IV, the row id as additional authenticated
  data (a ciphertext cannot be moved to another row). Stored as `v1:<iv>:<tag>:<data>`.
- **Settings extras.** The global system prompt is editable in Settings now (needed in phase 3).
- **Extra columns.** `runs` has `input`, `process_snapshot`, `tool_calls` and
  `restarted_from_run_id`; `run_steps` has `order`, `name`, `cost`; `inbound_messages` has
  `message_id` and `routing_reason`; `human_requests` has `kind` and `decision`;
  `assistant_messages` has `session_id`. A `run_messages` table holds the agent conversation
  (see phase 3).
- **Host port.** `docker-compose.yml` maps `${PM_PORT:-3000}:3000`, so a busy port 3000 on the
  host can be avoided without editing the file.
- **Agent sandbox design (prepared now, implemented in phase 3).** A single `runner` UID cannot
  keep runs apart: processes with the same UID can read each other's files and
  `/proc/<pid>/environ`. Each run therefore gets its own UID in the `runner` group. The server
  (user `app`) may start exactly one root helper, `/usr/local/bin/pm-sandbox`, through sudo; the
  helper switches to the run's UID with `setpriv` and a clean environment. `runner` has no sudo
  rights. The entrypoint prepares `/data` as root (`db` and `memory` 0700, `runs` 0711) and then
  drops to `app`.
- **shadcn/ui.** Components were added with the shadcn CLI. The CLI wrote `import { cn } from
"cn"` and added the unrelated npm packages `cn` and `next-themes`; both were removed and the
  imports point at `@/lib/utils`. Theme follows the OS (`prefers-color-scheme`).

## Phase 2

- **Disk is the source of truth for skills and scripts.** Nothing about them is cached in the
  database; every list reads the folders, so files added or edited by hand appear immediately.
- **Skill validation.** Names follow the Agent Skills rules (lowercase letters, digits, single
  hyphens, max 64) and must match the folder name; `description` is required (max 1024). A
  broken SKILL.md is listed with a warning instead of failing the list. Saving keeps extra
  frontmatter fields (`license`, `metadata`, `allowed-tools`, …). Other files in a skill folder are
  shown read-only.
- **Scripts are flat files** (no subfolders) in `global/` or `<process-id>/`, saved with mode 0755. Deleting a process deletes its script folder.
- **Process saves replace the step list.** Steps keep their id when they are sent back with one;
  steps left out are deleted. Referenced skills and secrets must exist (400 otherwise).
- **Tool registry** lives in `@pm/shared` (`toolRegistry`), so the UI, API validation and the
  engine use the same ids. `complete_step` is always on and cannot be deselected.
- **Multi-selects** are checkbox lists rather than a combobox component; simple and enough for
  the first version.
- **UI verification.** Besides the API tests, the phase was checked by driving the UI in
  headless Chromium (Playwright, outside the repo) against the Docker image.
- **Login redirect fix.** After logging in you return to the page you came from.

## Phase 3

- **Conversation in our own database, not Mastra snapshots.** A run is one conversation, stored
  message by message in `run_messages` (AI SDK `ModelMessage` JSON). The engine replays it on
  every model call. This makes pausing and resuming (phase 4) and restarts straightforward and
  keeps the Mastra surface to one function (`runTurn` in `packages/engine/src/agent.ts`). Mastra
  storage (LibSQL) is not used.
- **Where things live.** `packages/engine` has the run engine (`runner.ts`: steps, limits,
  events, persistence), the tools and the sandbox client. Only `agent.ts` and `model.ts` import
  Mastra / the AI SDK. The server provides a `RunHost` (settings, secrets, skills, event bus).
- **Run snapshot.** A run stores a snapshot of the process and its steps; editing a process does
  not change running runs. "Restart run" uses the current process version with the same input.
- **Step loop.** Each step appends one user message (step instructions + full SKILL.md of the
  selected skills, or the list of all skills plus `read_skill` when none are selected). The loop
  stops when `complete_step` is called (`stopWhen`). If the model stops without calling it, the
  engine sends a reminder, at most 3 times, then fails the run.
- **No automatic retries, enforced in our layer.** Mastra 1.87 retries failed model calls with
  back-off and ignores `maxRetries: 0` in `agent.generate` (it reads a default of 2). `model.ts`
  wraps the model so every error is marked non-retryable; a failed call now fails the run after
  exactly one attempt (covered by a test).
- **Tool errors.** Expected problems (missing file, bad path, HTTP error, web search not
  configured, non-zero exit code) are returned to the agent as `{ error }` / `exitCode`. Any
  other exception in a tool fails the run.
- **Limits.** Tool calls are counted before each call; tokens after each model step. Going over
  either limit aborts the model call and fails the run with a clear message.
- **Sandbox implementation.** `docker/pm-sandbox.mjs` (root, via sudo) reads a JSON header from
  stdin, creates `/data/runs/<id>/workspace` (0700, owned by the run UID), and runs the command
  with `prlimit` (256 processes, 2 GB file size) and `setpriv` (per-run UID, `runner` group, no
  supplementary groups, no capabilities, `no_new_privs`), with a clean environment
  (`PATH`, `HOME`, `TMPDIR`, `LANG` + the process secrets) and a time-out. File tools run
  `packages/engine/src/fsop.mjs` inside the same sandbox, so the server never needs access to a
  workspace. Scripts are read by the server directly (they are not secret) and are read-only for
  agents. Defaults: 120 s per command (max 600 s), 64 KB output per stream.
- **Sandbox test.** `pnpm test:docker` builds the image and runs
  `apps/server/src/sandbox-selftest.ts` inside it (19 checks: no access to `/data/db`, the
  server environment, other runs' workspaces or `/data/runs`; only linked secrets in `env`;
  per-run UIDs; no sudo; scripts runnable but not writable; time-out and output limit).
- **Workspace files are not shown in the UI** (the server cannot read them by design). The agent
  reports results through step outputs.
- **Live updates.** Every `run_events` insert is published on an in-process bus. The SSE
  endpoint sends the backlog first (supports `Last-Event-ID`) and then live events; token updates
  are sent as `update` signals. The worker polls for queued runs every 2 s and is also kicked
  directly; concurrency is 3 runs.
- **fetch_url** uses linkedom + Readability, follows redirects, 30 s time-out, returns at most
  30,000 characters of text. There is no private-network blocking, because the agent can use
  `curl` in bash anyway.
- **Web search** is Tavily (`POST /search`, Bearer key) or Brave (`GET /res/v1/web/search`,
  `X-Subscription-Token`), at most 20 results.

## Phase 4

- **Pause and resume without Mastra suspend/resume.** `ask_human` is a tool without `execute`:
  calling it ends the agent turn with a pending tool call. The engine stores a
  `human_requests` row (with the `tool_call_id`), sets the step and run to
  `waiting_for_human` and stops. Everything needed to continue is in the database, so a waiting
  run survives restarts (restart recovery only fails runs that were `running`).
- **Resuming.** Answering stores the answer and puts the run back to `queued`; the worker picks
  it up. The engine then adds the answer to the conversation (once, tracked with
  `human_requests.applied`):
  - a question: as the tool result of the pending `ask_human` call; the step continues;
  - an approval (`requireHuman`): as a user message
    `Human review of step "<name>": APPROVED|REJECTED. Comment from the human: …`; the step is
    done and the next step starts. What happens after a rejection is up to the process
    instructions.
- **Approvals need a decision, questions need an answer** (400 otherwise). A request can be
  answered once (409 afterwards). `ask_human` counts as a tool call for the run limit.
- **Notifications.** The sidebar shows the number of open requests (polled every 5 s and
  refreshed by live run events). The Inbox page has an "Action required" list. E-mail
  notifications are out of scope.
- **Run page.** Open requests are shown at the top with an answer form; answered questions and
  decisions are shown on their step.

## Phase 5

- **Only new mail.** On its first connection a trigger stores the mailbox `UIDVALIDITY` and
  `UIDNEXT`. Only unseen messages from that UID on are processed, so enabling a trigger on a
  mailbox full of unread mail does not start runs for old mail. After each message the stored
  position moves past it. If `UIDVALIDITY` changes (mailbox rebuilt), the position is reset.
- **No double processing.** Handled messages (also rejected ones) are flagged `\Seen`; the stored
  UID position and a `(trigger, Message-ID)` check prevent reprocessing after restarts or when
  someone marks a mail unread.
- **IMAP IDLE.** imapflow idles automatically. Its default waits 15 s after each command before
  it idles again, so mail arriving in that window was noticed late; `autoIdleDelay` is 1 s. There
  is also a check every 60 s. Reconnects use back-off from 1 s up to 60 s. Measured against a real
  IMAP server (GreenMail): a new mail starts a run in about 1.7 s.
- **Allowlist.** Entries are addresses (exact match) or domains (`example.com` or `@example.com`,
  exact domain, no subdomains). An empty allowlist rejects all mail. The check uses the `From`
  address. That header can be forged; checking SPF/DKIM/DMARC results is not part of the MVP,
  so the allowlist is one layer next to the sandbox and the untrusted-input prompt rules.
- **Rejected mail is stored** (status `rejected`) but never sent to the LLM.
- **Routing** uses Mastra structured output with `jsonPromptInjection` (schema in the prompt),
  because OpenAI-compatible endpoints differ in `response_format` support. An id that is not an
  enabled process counts as no match. If routing fails (no LLM configured, endpoint down), the
  message becomes `unrecognized` with the reason, so it can be started by hand.
- **Run input for e-mail:** `From`, `Subject`, `Date` and the text body (HTML is converted to text
  when there is no text part), at most 100,000 characters.
- **Several mailboxes** are supported (one listener each). The IMAP password is a system secret.
  Triggers are configured under Settings → E-mail triggers, with a live connection status.
- **Manual start** of an `unrecognized` (or `dismissed`) message links the run to the message.
- **IMAP test.** `apps/server/src/mail.imap.test.ts` runs against GreenMail when `PM_IMAP_TESTS=1`
  (see the file for the `docker run` command).

## Phase 6

- **Assistant turns are streamed** with Mastra `agent.stream` (`streamTurn` in `agent.ts`). The
  HTTP endpoint `POST /api/assistant/sessions/:id/messages` answers with server-sent events
  (`text`, `tool_call`, `tool_result`, `change`, `error`, `done`); the browser reads them with
  `fetch` (EventSource only supports GET).
- **History.** Each assistant message stores the visible text, tool calls, changes and the raw
  model messages of that turn; later turns in the same chat replay those. A new chat starts empty
  apart from the memory index. Chats are identified by a client-generated UUID.
- **Tools use the same services** as the API (`SkillsService`, `ScriptsService`,
  `ProcessesService`), so validation is identical. Validation errors are returned to the model so
  it can correct itself. Processes are created with secret _names_; values are never available.
  The assistant has no tools to start runs, run commands or read secret values.
- **Memory.** Markdown files in `/data/memory/` (lowercase relative paths ending in `.md`), indexed
  in an FTS5 table (`memory_fts`, porter stemming) that is rebuilt from the files on startup and
  updated on each write. `memory/index.md` is created with a short description of the system on
  first start and loaded into every chat (cut at 6,000 characters). Tools: `memory_search`,
  `memory_read` (added, so the assistant can read a whole file) and `memory_write`
  (append or replace).
- **Changes** made by the assistant are shown as cards with a link to the created or changed
  skill, script or process (memory updates are shown without a link).
- **One reply at a time per chat** (409 while the assistant is still answering).

## Phase 7

- **The end-to-end scenario was verified with a scripted model, not a real LLM.** No API key was
  available during the build. On a fresh volume, through the UI only: LLM settings and
  "Test connection", a mailbox (GreenMail), the assistant creating the "Software approval"
  process (Research → Assessment with approval → Finalize), an e-mail "Software approval for
  Notion", routing (the run started 0.7 s after the mail arrived), live run view, approval with a
  comment, and the run ending as `done` with the decision written to `decision.md`. The model's
  answers in that test were scripted (see `packages/engine/src/testing/fake-llm.ts` for the fake
  endpoint); the quality of real research, routing and assistant output depends on the model you
  configure.
- **Login throttling fix.** The throttle used `X-Forwarded-For` as its key. An agent inside the
  container can reach `localhost:3000` and set that header, so it could have brute-forced the
  admin password without being slowed down. The key is now the socket address, plus a global key
  (back-off after 20 failures from anywhere). Covered by a test.
- **Sandbox re-check** (26 checks in `pnpm test:docker`), now also through the real tool code:
  `run_script` runs as the run UID with only the process secrets and cannot read the database;
  file tools cannot leave the workspace, cannot follow a symlink to the database, and cannot
  write scripts.
- **Known limits of the sandbox** (acceptable for the MVP, documented here):
  - Network access is not restricted (the agent needs the web). Agent commands can reach other
    hosts on the Docker network and the app's own HTTP port (which requires login).
  - Scripts and skills of all processes are readable by every run (they are not secret).
  - There is no memory or disk quota per run; there is a limit of 256 processes and 2 GB per
    file. Use Docker's `mem_limit` if needed.
  - `/tmp` is shared between runs (sticky bit); `TMPDIR` points to the run workspace.
  - The allowlist checks the `From` header, which can be forged.
- **Structured logging.** pino JSON to stdout, one line per API request (method, path, status,
  duration; no bodies), plus run, mail and error events. Secrets are redacted by key name and are
  never passed to the logger.
- **Runs list refresh.** The list refreshes every 3 s (2 s while runs are active), so a run
  started by e-mail shows up quickly.
- **Password hash helper** runs inside the image:
  `docker compose run --rm -it app node --import tsx src/hash-password.ts`.

## Fix: reasoning models (Mistral 422)

- Reasoning models return `reasoning_content`. `@ai-sdk/openai-compatible` sends it back in the
  assistant messages of the next call, and Mistral rejects that with `422 extra_forbidden`. That
  broke every multi-step run and every assistant turn with a tool call. The model wrapper in
  `packages/engine/src/model.ts` now strips reasoning parts from the prompt before every call.
  Stored conversations keep the reasoning, so old failed runs work again after **Restart run**.
- Model errors are rewritten into a compact error: HTTP status plus the response body (max. 500
  characters). The request body (the whole prompt, including e-mail content) and response
  headers are no longer in the error, so they no longer end up in the logs.

## Router instructions as a markdown file

- The router prompt was hard-coded. It is now `/data/router/ROUTER.md`: created with the default
  at startup, read on every routing call (so edits apply to the next e-mail without a restart),
  and editable on the **Router** page (edit / preview, reset to default). A file, not a database
  setting, so it is backed up with the volume and can be versioned like skills.
- `ROUTER_GUARDRAILS` (untrusted e-mail, only listed ids) and the answer format stay in code and
  are always appended. Editing the file can change _how_ the router decides, not make it follow
  instructions from e-mails. The page shows these fixed rules read-only.
- An empty or missing file falls back to the default.

## Keyless web search ring

- `web_search` can use a **keyless ring**: the free, anonymous tiers of Exa (MCP), Parallel (MCP),
  Firecrawl (REST without auth) and Keenable (public REST), the same endpoints Hermes Agent uses.
  Each search starts at the next vendor (round-robin, random start per process). Rate limits,
  refusals (401/402/403), 5xx, network errors and time-outs move the search on to the next
  vendor; other errors (e.g. 400) stop it. When all four fail, the tool returns an error the
  agent can see.
- Failing over to _another vendor_ within one tool call is not an automatic retry of the run: the
  same request is never repeated at the same vendor, and a failed run still needs a manual restart.
- Scraping (DuckDuckGo HTML, Mojeek, public SearXNG instances) was tested first and rejected:
  all of them answer server requests with a bot check or captcha.
- Privacy: only the query is sent. No user or installation identifiers; Keenable gets the app
  name `process-manager` (it requires one), Parallel a random per-process session id.
- Settings: a switch turns the ring on or off. Off means the own provider (Tavily or Brave) with
  an API key. Installations from before the ring that already have a key keep their provider;
  installations without a key default to the ring.

## Step flow (dependencies)

- **Model.** A step has `dependsOn`: the steps it runs after. A step starts as soon as all of them
  are done, so paths run independently: a short path goes on while a long one is still busy, and a
  step with several dependencies waits for all of them (a join). No dependencies: the step starts
  when the run starts. Migration 0004 makes every existing step depend on the previous one, so
  existing processes behave exactly as before.
- **Migrations 0003 and 0004.** 0003 is the `parallel` flag from a build that never reached
  `main` but did run on a test database; 0004 turns that flag (or the plain order) into
  `depends_on` and drops it. Drizzle only compares timestamps, so 0003 carries a timestamp from
  before that build: databases that already ran it skip it, all others run both.
  `packages/db/src/migrations.test.ts` covers a fresh database, the released schema and that
  test database.
- **API.** The process input uses `after`: indexes of earlier steps in the list (left out: the
  previous step). Indexes must point backwards, so a saved flow can never have a loop; the editor
  keeps its steps in that order. `Step.dependsOn` holds step ids. Run snapshots from before this
  change have no `dependsOn` and run one step after the other (`withDependencies`).
- **Conversations.** `run_messages.run_step_id` is the step that produced the message. A step with
  exactly one dependency continues that step's conversation (the chain of single parents back to
  the start or to a join), so sequential processes keep one conversation per run as before and a
  path keeps its own history. A join starts a fresh conversation with the outputs (and approval
  decisions) of every step before it. Rows with a null `run_step_id` (older runs) belong to the
  start of the flow.
- **Human in the loop.** A step can ask a question or wait for approval while other steps keep
  running; the run stays `running` and the open request is already shown (the human-requests list
  includes running runs). An answer wakes the waiting step right away. The run only becomes
  `waiting_for_human` when no step can go on.
- **Failure.** Any step error aborts the other running steps (shared abort signal) and fails the
  run; every running step is marked failed. No retries, as before.
- **Shared resources.** Steps share the run workspace, the limits (tool calls and tokens are
  counted per run) and the worker slot (one run still counts as one). Steps that may run at the
  same time are named in the step prompt, with a request to use file names that do not clash.
- **Editor.** The steps are edited as a top-to-bottom flow (React Flow, `@xyflow/react` 12.12.1;
  13.x was only weeks old). Positions are computed, not stored: a step's row is one below its
  deepest dependency, and within a row steps sit under their dependencies. Clicking a step opens
  its settings in a panel on the right. + below a step inserts the next step (what came after it
  now comes after the new step), + left/right adds a step that runs at the same time. Dragging from
  a step's bottom dot to another step adds a dependency (refused when it would make a loop);
  selecting a line and pressing Delete, or the × on it, removes one. Removing a step reconnects the
  steps after it to the steps before it. The editing operations are pure functions in
  `apps/web/src/lib/flow.ts` with unit tests. The run page shows the same flow, read-only, coloured
  by step status.
