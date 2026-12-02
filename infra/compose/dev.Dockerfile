# Development image shared by api, worker, web and migrate.
# Dependencies are installed inside the image (Linux binaries); source changes are
# synced in by `docker compose watch`, so no bind mounts are needed on Windows/macOS.
FROM node:26.12.1-alpine

# git and the docker CLI (with buildx) are for the worker: it clones commits, then builds
# and pushes images through the host's Docker socket (ROADMAP 1.3, ADR-0006).
RUN apk add --no-cache git docker-cli docker-cli-buildx \
  && npm install -g pnpm@12.19.0 \
  && mkdir /repo \
  && chown node:node /repo

# An empty named volume mounted here (the worker's Traefik routes, ADR-0008) takes over this
# owner, so the worker writes it without being root.
RUN mkdir -p /traefik/dynamic && chown node:node /traefik/dynamic

# Run as the unprivileged "node" user; it owns /repo so tools like Vite can write temp files.
USER node
WORKDIR /repo

# Install dependencies first so this layer is cached until a manifest changes.
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=node:node apps/api/package.json apps/api/
COPY --chown=node:node apps/worker/package.json apps/worker/
COPY --chown=node:node apps/web/package.json apps/web/
COPY --chown=node:node packages/shared/package.json packages/shared/
COPY --chown=node:node packages/db/package.json packages/db/
COPY --chown=node:node packages/github/package.json packages/github/
RUN pnpm install --frozen-lockfile

COPY --chown=node:node . .
