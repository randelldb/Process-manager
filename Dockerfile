# syntax=docker/dockerfile:1

ARG NODE_IMAGE=node:24-bookworm-slim

# ---- build: install everything, build the web app --------------------------------------------
FROM ${NODE_IMAGE} AS build
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.18.1
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/engine/package.json packages/engine/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @pm/web build
# Production dependencies only, for the runtime image.
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules \
  && pnpm install --frozen-lockfile --prod

# ---- runtime ----------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
# sudo: lets `app` start the sandbox helper as root (and nothing else).
# Common tools for the agent's bash commands.
RUN apt-get update \
  && apt-get install -y --no-install-recommends sudo ca-certificates curl git jq python3 unzip \
  && rm -rf /var/lib/apt/lists/*

# Two users: `app` runs the server, `runner` is the identity (group) for agent commands.
# Each run gets its own UID in the `runner` group, so runs cannot read each other's files.
RUN groupadd --system --gid 10001 app \
  && useradd --system --uid 10001 --gid app --home-dir /nonexistent --shell /usr/sbin/nologin app \
  && groupadd --system --gid 10002 runner \
  && useradd --system --uid 10002 --gid runner --home-dir /nonexistent --shell /usr/sbin/nologin runner

COPY docker/pm-sandbox /usr/local/bin/pm-sandbox
COPY docker/pm-sandbox.mjs /usr/local/lib/pm-sandbox.mjs
COPY docker/sudoers /etc/sudoers.d/pm-sandbox
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 0755 /usr/local/bin/pm-sandbox /usr/local/bin/entrypoint.sh \
  && chmod 0644 /usr/local/lib/pm-sandbox.mjs \
  && chmod 0440 /etc/sudoers.d/pm-sandbox \
  && visudo -cf /etc/sudoers.d/pm-sandbox

WORKDIR /app/apps/server
COPY --from=build --chown=root:root /src /app

ENV NODE_ENV=production \
  DATA_DIR=/data \
  PORT=3000 \
  WEB_DIST=/app/apps/web/dist \
  RUNNER_USER=runner \
  MASTRA_TELEMETRY_DISABLED=1

VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD curl -fsS http://localhost:3000/api/health || exit 1

# The entrypoint prepares /data as root, then drops to the `app` user.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "--import", "tsx", "src/main.ts"]
