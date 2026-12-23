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
