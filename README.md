# Liman

[![CI](https://github.com/Enesyldrm00/Liman/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Enesyldrm00/Liman/actions/workflows/ci.yml)

A small self-hosted PaaS: push to GitHub, Liman builds the image, deploys it and serves it on its own subdomain.

> Phase 1 of 4: it builds and deploys with Docker on one machine. Kubernetes, observability and a public deployment follow (see [Status](#status)). The full plan lives in `docs/ROADMAP.md`.

![Liman demo: create an app from a GitHub repository, add an encrypted environment variable, start a build, follow the live log and open the deployed app](docs/screenshots/liman-demo.gif)

_From repository to live app: create the app, add a secret, press Build now, watch the log, open the app._

## What it does

- **Push to deploy.** A push to the configured branch reaches Liman as a signed GitHub webhook. Liman clones that exact commit, builds the repository's `Dockerfile`, pushes the image to its registry and starts it.
- **No failed requests on a deploy, and no bad releases.** The new version gets traffic only after its own health check passes three times in a row, and the old one is stopped only after the switch. If the new one fails, crashes or does not build, the old version keeps serving. The end-to-end run checks both (see [Measurements](#measurements)).
- **Build now.** A new app can go live before its first push, and a build that failed for a passing reason (say, the registry was down) can be retried for the same commit. One manual build per app every 10 seconds.
- **Live build logs** in the panel, streamed over SSE, with secrets masked.
- **Deploy history, rollback and redeploy.** Rolling back deploys an earlier image by digest, without building again.
- **Encrypted environment variables**, given to the app only at runtime (AES-256-GCM, never in the image or the build).
- **Safe under concurrency.** Quick pushes, cancels, crashed workers and lost queue jobs end in a well-defined state (see [Design highlights](#design-highlights)).

## A walk through the panel

**1. Create an app.** Pick a repository and branch the GitHub App can see, then choose the subdomain, the port the app listens on and the health path Liman probes before it sends traffic.

![New app form: GitHub account, repository, branch, then name, subdomain, port and health path](docs/screenshots/01-new-app.png)

**2. The app page.** Repository, branch and deploy history in one place. A push to the branch starts a build; **Build now** builds the latest commit without one. Environment variables are encrypted and never shown again.

![App page: repository details, deployments, builds with a Build now button, and an encrypted environment variable shown only as dots](docs/screenshots/02-app-page.png)

**3. Live build log.** The log streams over SSE while the image is built and pushed to Liman's registry.

![Build log streaming live while the image is exported and pushed to the local registry](docs/screenshots/03-live-log.png)

**4. Health check, then traffic.** The new container must pass its health check three times in a row before the route switches to it.

![Finished build log: image pushed, container started, health check passed three times, traffic switched, build succeeded](docs/screenshots/04-build-succeeded.png)

**5. Live.** The app answers at its own subdomain, here `application-tracking-system.localhost`.

![The deployed sample app served at its own subdomain](docs/screenshots/05-live-app.png)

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
| Forged or replayed webhooks                  | HMAC-SHA256 over the raw body, constant-time compare; delivery IDs and `(app, commit)` are deduplicated                                                                                                           | ROADMAP §13                                                                                                 |
| Logs that must not lose or repeat a line     | Every line has a per-build sequence number; written to Postgres before it is published; SSE resumes with `Last-Event-ID`                                                                                          | [ADR-0007](docs/adr/0007-log-akisi-sse.md)                                                                  |
| Switching traffic without dropping a request | Traefik file provider, atomic rename, wait for Traefik to load the route, SIGTERM the old container afterwards                                                                                                    | [ADR-0008](docs/adr/0008-faz1-trafik-gecisi.md)                                                             |
| Secrets                                      | AES-256-GCM with the app and key as associated data; masked in logs; runtime only, so a rollback uses today's env                                                                                                 | [ADR-0009](docs/adr/0009-env-calisma-zamaninda.md)                                                          |
| Sign-in and CSRF from sibling subdomains     | GitHub App sign-in with PKCE, allow-list by GitHub ID, exact `Origin` check on every write                                                                                                                        | [ADR-0002](docs/adr/0002-oauth-app-yerine-github-app.md), [ADR-0003](docs/adr/0003-oturum-cerez-ve-csrf.md) |

## Measurements

Every number comes from a real measurement; the source and method of each is below the table.

| Measurement                                        | Median      | Range         | Samples      |
| -------------------------------------------------- | ----------- | ------------- | ------------ |
| Build time, first deploy of an app                 | 12.8 s      | 10.8 – 15.2 s | 10 builds    |
| Build time, update of a running app                | 11.2 s      | 10.7 – 15.3 s | 10 builds    |
| Push to live (webhook sent → new release answers)  | 11.2 s      | 10.6 – 15.1 s | 10 pushes    |
| Failed requests while switching to a new version   | 0           | —             | 43 requests  |
| Failed requests while a broken version was refused | 0           | —             | 269 requests |
| Webhook response time                              | 19 ms (p95) | —             | 50 pushes    |

Local stack, 2026-12-02: Windows 11, Docker Desktop, AMD Ryzen 7 8845HS, 32 GB RAM; the sample app is a small Node server on `node:26-alpine`, base image already pulled.

- **Build time** (`pnpm e2e --measure`, 10 rounds, a fresh app each): `finished_at − started_at` as the API reports it, so it covers clone, image build, push to the registry and the deploy with its health check. The first deploy is the app's first push; the update is the next push while the first version serves.
- **Push to live** (same rounds): from sending the signed webhook to the first response from the new release, polled every 100 ms. GitHub's and smee's delivery delay are not included.
- **Failed requests** (`pnpm e2e`): the app is asked for its release every 250 ms while `good-next` replaces `good`, and while the `bad-health` and `crash` deploys are tried and refused. Every request was answered by the old or the new release.
- **Webhook response time**: p95 over 50 pushes in the integration test (`apps/api/src/webhooks/webhook.test.ts`), against Postgres and Redis in containers.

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

| Step                     | Sample app tag      | Expected                                                                     |
| ------------------------ | ------------------- | ---------------------------------------------------------------------------- |
| Good commit              | `good`              | `succeeded`, serves `good`, exactly one active deployment                    |
| Second good commit       | `good-next`         | replaces it; every request during the switch is answered                     |
| Health check answers 500 | `bad-health`        | `failed (deploying)`, deployment `failed`; `good-next` answers every request |
| Exits on start           | `crash`             | `failed (deploying)`, deployment `failed`; old version keeps serving         |
| Dockerfile fails         | `bad-build`         | `failed (building)`, no deployment; old version keeps serving                |
| Rollback                 | —                   | the first build is the one active deployment, `good-next` superseded         |
| Two pushes back to back  | `good`, `good-next` | first `cancelled` and never deployed, second goes live                       |
| Manual build, new app    | branch head         | no push needed: `succeeded` and served; a second request within 10 s is 429  |
| Manual build again       | branch head         | a new build of the same commit succeeds and is the one active deployment     |

Setup, once:

1. Install the GitHub App on your copy of `liman-sample-app` (with its tags) and give it a branch no real app deploys, `e2e` by default. Every app on a pushed branch builds the commit, so the script refuses to run if another app uses that branch.
2. In `.env`: `E2E_SAMPLE_REPO=<owner>/liman-sample-app`, and `E2E_SESSION` set to the value of the `liman_session` cookie of a signed-in panel tab (browser dev tools → Application → Cookies). It is a password for your account: keep it in `.env` only, never on the command line (shell history), in an issue or on screen while recording; it expires after `SESSION_TTL_HOURS`, and signing out revokes it at once. Signing in again issues a new cookie, so copy it again then. The sample repository must be public: the script reads its tags with `git ls-remote` and no credentials.
3. `pnpm stack:up`, then `pnpm e2e` (about two minutes) or `pnpm e2e --measure [--rounds N]`. The script only talks plain `http` to `localhost`; any other `LIMAN_PUBLIC_URL` must be `https`.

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

Liman is a learning project with a real use: I deploy my own projects on it. I wrote the plan (`docs/ROADMAP.md`) and used [Claude Code](https://claude.com/claude-code) as a pair programmer to write the code, one roadmap sub-section per issue, branch and pull request. Every architectural decision is written up with its rejected alternatives in [`docs/adr/`](docs/adr/), every pull request carries a summary of what was done and why, and [`docs/NOTES.md`](docs/NOTES.md) records each phase and its weak spots. Before each merge, review and security-audit passes checked the branch against the roadmap's state machines and threat model, and CI (lint, types, tests against real Postgres and Redis, dependency audit) had to be green. The commit history is real: one squash commit per sub-section on `main`, the steps in its pull request.

## Documentation

- `docs/ROADMAP.md`: scope, architecture, state machines and the phase plan (Turkish)
- [`docs/adr/`](docs/adr/): architecture decision records (Turkish)
- [`docs/NOTES.md`](docs/NOTES.md): phase notes and known weak spots (Turkish)
- [`docs/github-app-setup.md`](docs/github-app-setup.md): creating the development GitHub App
