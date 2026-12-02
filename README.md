# Liman

[![CI](https://github.com/Enesyldrm00/Liman-Mini-Pass/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Enesyldrm00/Liman-Mini-Pass/actions/workflows/ci.yml)

A small self-hosted PaaS: push to GitHub, Liman builds the image, deploys it and serves it on its own subdomain.

> Phase 1 of 4: it builds and deploys with Docker on one machine. Kubernetes, observability and a public deployment follow (see [Status](#status)). The full plan lives in [`docs/ROADMAP.md`](docs/ROADMAP.md).

## What it does

- **Push to deploy.** A push to the configured branch reaches Liman as a signed GitHub webhook. Liman clones that exact commit, builds the repository's `Dockerfile`, pushes the image to its registry and starts it.
- **No downtime and no bad releases.** The new version gets traffic only after its own health check passes three times in a row. If it fails, crashes or does not build, the old version keeps serving.
- **Live build logs** in the panel, streamed over SSE, with secrets masked.
- **Deploy history, rollback and redeploy.** Rolling back deploys an earlier image by digest, without building again.
- **Encrypted environment variables**, given to the app only at runtime (AES-256-GCM, never in the image or the build).
- **Safe under concurrency.** Quick pushes, cancels, crashed workers and lost queue jobs end in a well-defined state (see [Design highlights](#design-highlights)).

<!-- Demo video and panel screenshots: add the links here (docs/images/). -->

## How it works

```mermaid
flowchart LR
  GH[GitHub App] -- "push webhook (HMAC)" --> API
  subgraph Liman
    API[API · Express] -- "builds, state" --> PG[(PostgreSQL<br/>source of truth)]
    API -- "jobs, cancel flags" --> R[(Redis<br/>BullMQ · Pub/Sub)]
    W[Worker] -- "claim, transitions" --> PG
    R -- jobs --> W
    W -- "log lines" --> R
    R -- "log lines (SSE)" --> API
    W -- "docker build / push" --> REG[(Registry)]
    W -- "run, health check,<br/>route file" --> APPS
    T[Traefik]
  end
  B[Browser] --> T
  T -- "liman.localhost" --> API
  T -- "&lt;sub&gt;.localhost" --> APPS[App containers]
  REG -- pull --> APPS
```

1. You sign in with GitHub, install the Liman GitHub App and pick a repository and branch.
2. A `push` to that branch reaches the API. The API checks the HMAC signature over the raw body, records the delivery and a `queued` build in one transaction, and only then adds the queue job.
3. The worker claims the build and moves it through `cloning → building → pushing → deploying → succeeded`. Each step is one conditional `UPDATE`: it changes the row only if the build is still in the expected state.
4. To deploy, the worker starts the new container next to the old one, probes its health path, then atomically rewrites the app's Traefik route file, waits until Traefik has loaded it, and only then stops the old container.
5. The app is served at `<subdomain>.<your-domain>`. Build logs are stored first, then published; the panel replays history and continues live without gaps or duplicates.

PostgreSQL is the source of truth for every state change; Redis carries the job queue, cancel flags and live logs, and can be lost without losing a build.

## Design highlights

| Problem                                      | What Liman does                                                                                                                                                                                                   | Decision                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Two pushes in quick succession               | The older queued build is cancelled in the same transaction that inserts the new one; a running one gets a cancel flag; a deploying one finishes, and a staleness check stops an older build from going live last | [ADR-0004](docs/adr/0004-durum-gecisleri.md)                                                                |
| A worker dies mid-build                      | Heartbeats stop; a reaper fails the build as `worker lost` after 60 s. A job lost between the database and the queue is re-added by a reconciler                                                                  | [ADR-0005](docs/adr/0005-kuyruk-ve-worker.md)                                                               |
| Forged or replayed webhooks                  | HMAC-SHA256 over the raw body, constant-time compare; delivery IDs and `(app, commit)` are deduplicated                                                                                                           | [ROADMAP §13](docs/ROADMAP.md#13-güvenlik)                                                                  |
| Logs that must not lose or repeat a line     | Every line has a per-build sequence number; written to Postgres before it is published; SSE resumes with `Last-Event-ID`                                                                                          | [ADR-0007](docs/adr/0007-log-akisi-sse.md)                                                                  |
| Switching traffic without dropping a request | Traefik file provider, atomic rename, wait for Traefik to load the route, SIGTERM the old container afterwards                                                                                                    | [ADR-0008](docs/adr/0008-faz1-trafik-gecisi.md)                                                             |
| Secrets                                      | AES-256-GCM with the app and key as associated data; masked in logs; runtime only, so a rollback uses today's env                                                                                                 | [ADR-0009](docs/adr/0009-env-calisma-zamaninda.md)                                                          |
| Sign-in and CSRF from sibling subdomains     | GitHub App sign-in with PKCE, allow-list by GitHub ID, exact `Origin` check on every write                                                                                                                        | [ADR-0002](docs/adr/0002-oauth-app-yerine-github-app.md), [ADR-0003](docs/adr/0003-oturum-cerez-ve-csrf.md) |

## Measurements

Every number comes from a real run on the local stack; the method is below the table.

| Measurement                                       | Median      | Range         | Samples      |
| ------------------------------------------------- | ----------- | ------------- | ------------ |
| Build time (clone, build, push, deploy)           | 13.1 s      | 10.8 – 13.8 s | 20 builds    |
| Push to live (webhook sent → new release answers) | 11.1 s      | 10.7 – 13.7 s | 10 pushes    |
| Webhook response time                             | 19 ms (p95) | —             | 50 pushes    |
| Requests failed while a broken release was tried  | 0           | —             | 286 requests |

Measured on 2026-12-02: Windows 11, Docker Desktop, AMD Ryzen 7 8845HS, 32 GB RAM; the sample app is a small Node server on `node:26-alpine`, base image already pulled.

- **Build time**: `finished_at − started_at` of each build as the API reports it, so it covers clone, image build, push to the registry and the deploy with its health check. Median of all builds over 10 rounds of the sample app.
- **Push to live**: from sending the signed webhook to the first response from the new release, while the previous release is serving; polled every 100 ms. GitHub's and smee's delivery delay are not included. Median of 10 pushes.
- **Webhook response time**: p95 over 50 pushes in the integration test (`apps/api/src/webhooks/webhook.test.ts`).
- **Failed requests**: `pnpm e2e` asks the app for its release every 250 ms while the `bad-health`, `crash` and `bad-build` commits are tried; the previous release answered all of them.
- Build and push-to-live are `pnpm e2e --measure`; build times cluster around 11 s and 13 s, most likely because the health check probes every 2 s and needs three answers in a row.

## Status

| Phase | What                                                       | Version  | State       |
| ----- | ---------------------------------------------------------- | -------- | ----------- |
| 0     | Skeleton: monorepo, local stack, GitHub sign-in, repo list | `v0.1.0` | Done        |
| 1     | Build and deploy with Docker                               | `v0.2.0` | In progress |
| 2     | Kubernetes (k3s), isolated builds                          | `v0.3.0` | Planned     |
| 3     | Observability, Helm, self-deploy                           | `v0.4.0` | Planned     |
| 4     | Live on a VPS with TLS and backups                         | `v1.0.0` | Planned     |

### Known limitations (Phase 1)

Accepted on purpose and recorded in ADRs; Phase 2 removes the first two.

- Apps share one Docker network and can reach each other (Phase 2: NetworkPolicy).
- The worker builds through the host's Docker socket, which is root-equivalent on the host. Only allow-listed users can deploy ([ADR-0006](docs/adr/0006-docker-socket-riski.md); Phase 2: rootless Buildah in user namespaces).
- One node, no high availability. No build cache: every build starts from scratch.
- A rollback restores the image, not the environment variables ([ADR-0009](docs/adr/0009-env-calisma-zamaninda.md)).

## Requirements

- Node.js 26 (see `.nvmrc`)
- pnpm 12 (`npm i -g pnpm@12.19.0`)
- Docker (the local stack and the database tests)

## Commands

| Command          | What it does                                                                |
| ---------------- | --------------------------------------------------------------------------- |
| `pnpm install`   | Install all workspace dependencies                                          |
| `pnpm build`     | Build every package                                                         |
| `pnpm lint`      | Run ESLint (typescript-eslint strict)                                       |
| `pnpm typecheck` | Type-check every package                                                    |
| `pnpm test`      | Run all Vitest projects (needs Docker for database tests)                   |
| `pnpm e2e`       | End-to-end scenarios against the running stack ([below](#end-to-end-tests)) |
| `pnpm format`    | Format the repo with Prettier                                               |

## Local stack

Requires Docker and a filled-in `.env` (copy `.env.example`; GitHub values from [`docs/github-app-setup.md`](docs/github-app-setup.md)). Without it the API refuses to start. Starts Postgres, Redis, a registry, Traefik, api, worker and web:

```sh
pnpm stack:up        # build and start, wait until healthy
pnpm stack:watch     # same, plus live sync of source changes
pnpm stack:webhooks  # also start the smee forwarder for real GitHub pushes
pnpm stack:down
```

| URL                        | What                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| http://liman.localhost     | Panel                                                                                       |
| http://liman.localhost/api | API                                                                                         |
| http://`<sub>`.localhost   | Deployed apps                                                                               |
| `localhost:5433`           | Postgres, user `liman`, password `POSTGRES_PASSWORD` (only with `pnpm stack:up:host-ports`) |
| `localhost:6379`           | Redis, password `REDIS_PASSWORD` (only with `pnpm stack:up:host-ports`)                     |
| `localhost:5000`           | Registry                                                                                    |

The stack needs `POSTGRES_PASSWORD` and `REDIS_PASSWORD` in `.env` (`openssl rand -hex 24`). Postgres only applies its password when the data volume is created; to change it on an existing volume, run `ALTER USER liman PASSWORD '<new>';` in `docker compose -f infra/compose/compose.yaml --env-file .env exec postgres psql -U liman` before updating `.env`, or remove the volume with `docker compose … down -v`.

## GitHub App

Sign-in, repository access and webhooks go through a GitHub App. For development, create your own development App (ours is `liman-dev-06`) and store its credentials in `.env` and `secrets/` (both git-ignored); the steps are in [`docs/github-app-setup.md`](docs/github-app-setup.md).

## End-to-end tests

`pnpm e2e` drives the running stack the way a user would: it creates a throwaway app (`e2e-xxxxxx`) for [liman-sample-app](https://github.com/Enesyldrm00/liman-sample-app), sends **signed fake push webhooks** for known commits, watches builds through the API and asks the deployed app which release it serves. Clone, build, registry, containers and Traefik are all real; only the push is simulated, so the run does not depend on GitHub delivering a webhook. Each app is deleted at the end (`--keep` leaves them running).

| Step                     | Sample app tag      | Expected                                                                   |
| ------------------------ | ------------------- | -------------------------------------------------------------------------- |
| Good commit              | `good`              | `succeeded`, serves `good`, exactly one active deployment                  |
| Second good commit       | `good-next`         | replaces it                                                                |
| Health check answers 500 | `bad-health`        | `failed (deploying)`; `good-next` answers every request during the attempt |
| Exits on start           | `crash`             | `failed (deploying)`; old version keeps serving                            |
| Dockerfile fails         | `bad-build`         | `failed (building)`; old version keeps serving                             |
| Rollback                 | —                   | the first build is live again                                              |
| Two pushes back to back  | `good`, `good-next` | first `cancelled` and never deployed, second goes live                     |

Setup, once:

1. Install the GitHub App on your copy of `liman-sample-app` (with its tags) and give it a branch no real app deploys, `e2e` by default. Every app on a pushed branch builds the commit, so the script refuses to run if another app uses that branch.
2. In `.env`: `E2E_SAMPLE_REPO=<owner>/liman-sample-app`, and `E2E_SESSION` set to the value of the `liman_session` cookie of a signed-in panel tab (browser dev tools → Application → Cookies). It is a password for your account: keep it in `.env` only and sign out to revoke it.
3. `pnpm stack:up`, then `pnpm e2e` (about two minutes) or `pnpm e2e --measure [--rounds N]`.

A worker killed mid-build is covered by the integration tests (`apps/worker/src/jobs/jobs.test.ts`) and checked by hand on 2026-12-02: `docker kill liman-worker-1` while a build was in `building`, then `docker start`; the build ended as `failed (building): worker lost` 67 s after the kill.

## Layout

```
apps/api        Express API (webhook, SSE)
apps/worker     Build and deploy worker
apps/web        React panel
packages/shared Zod schemas, types, constants
packages/db     Drizzle schema, migrations, database client
packages/github GitHub App client (JWT, installation tokens)
scripts/e2e     End-to-end scenarios and measurements
infra/compose   Local stack (Docker Compose, Traefik)
```

## Database

The schema lives in `packages/db/src/schema.ts`; SQL migrations are generated into `packages/db/migrations` and committed.

```sh
pnpm --filter @liman/db generate --name <change>   # write a new migration after editing the schema
pnpm --filter @liman/db migrate                    # apply migrations (uses DATABASE_URL)
```

In the local stack the one-shot `migrate` service applies them before api and worker start.

## App contract

A repository deployed on Liman must follow these rules:

- A `Dockerfile` at the repository root (no buildpacks).
- The app listens on `0.0.0.0:$PORT`, not `127.0.0.1`. Liman sets `PORT` to the port configured for the app.
- The health path (default `/`) returns 200–399 once the app is ready; traffic only moves to a healthy version.
- On `SIGTERM` the app shuts down cleanly within 25 seconds.
- The app is stateless; the container disk is lost on restart.
- Secrets are not needed at build time; environment variables are given only at runtime.
- It fits within 256 MB of memory and 0.5 CPU by default.

## How this was built

Liman is a learning project with a real use: I deploy my own projects on it. I wrote the plan ([`docs/ROADMAP.md`](docs/ROADMAP.md)) and used [Claude Code](https://claude.com/claude-code) as a pair programmer to write the code, one roadmap sub-section per issue, branch and pull request. Every architectural decision is written up with its rejected alternatives in [`docs/adr/`](docs/adr/), every pull request carries a summary of what was done and why, and [`docs/NOTES.md`](docs/NOTES.md) records each phase and its weak spots. Before each merge, review and security-audit passes checked the branch against the roadmap's state machines and threat model, and CI (lint, types, tests against real Postgres and Redis, dependency audit) had to be green. The commit history is real: one squash commit per sub-section on `main`, the steps in its pull request.

## Documentation

- [`docs/ROADMAP.md`](docs/ROADMAP.md): scope, architecture, state machines and the phase plan (Turkish)
- [`docs/adr/`](docs/adr/): architecture decision records (Turkish)
- [`docs/NOTES.md`](docs/NOTES.md): phase notes and known weak spots (Turkish)
- [`docs/github-app-setup.md`](docs/github-app-setup.md): creating the development GitHub App
