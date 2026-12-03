/**
 * Manual build (ROADMAP 1.7) against real Postgres and Redis: the rate limit and the cancel
 * flags live in Redis. GitHub is a stand-in and the queue a recorder.
 */
import { createSecretKey, randomBytes } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import {
  apps,
  builds,
  createDb,
  createEnvCipher,
  githubInstallations,
  runMigrations,
  users,
  type DbClient,
} from "@liman/db";
import { GitHubApiError, type BranchHead, type GitHubApp } from "@liman/github";
import {
  apiErrorSchema,
  buildCancelKey,
  buildSchema,
  type BuildStatus,
  type Repo,
} from "@liman/shared";
import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { GitHubAuth } from "../auth/github.js";
import { createSessionStore } from "../auth/sessions.js";
import type { Config } from "../config/index.js";
import { createLogger } from "../logger.js";
import type { PipelineQueue } from "../queue.js";
import { unusedLogHub } from "../test/stubs.js";
import { apiRoutes } from "./index.js";

const PUBLIC_URL = "http://liman.localhost";
const REPO_ID = 501;
const HEAD_SHA = "c".repeat(40);

let pgContainer: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let dbClient: DbClient;
let redis: Redis;

beforeAll(async () => {
  [pgContainer, redisContainer] = await Promise.all([
    new PostgreSqlContainer("postgres:18.6-alpine").start(),
    new RedisContainer("redis:8.10.3-alpine").start(),
  ]);
  dbClient = createDb(pgContainer.getConnectionUri());
  await runMigrations(dbClient.db);
  redis = new Redis(redisContainer.getConnectionUrl());
});

afterAll(async () => {
  await Promise.all([dbClient.close(), redis.quit()]);
  await Promise.all([pgContainer.stop(), redisContainer.stop()]);
});

// ---------------------------------------------------------------------------------------
// GitHub stand-in and queue recorder

const github = {
  /** Repositories each installation (GitHub ID) can read. */
  repos: new Map<number, Repo[]>(),
  /** Branch name → head; `null` when the repository has no such branch. */
  head: null as BranchHead | null,
  fail: false,
  calls: [] as string[],
  /** Runs while the branch is looked up: a change that lands during the GitHub calls. */
  duringLookup: null as (() => Promise<void>) | null,
};

const fakeGitHubApp: GitHubApp = {
  listRepos: () => Promise.reject(new Error("not used")),
  listBranches: () => Promise.reject(new Error("not used")),
  findInstalledRepo(installationId, repoId) {
    github.calls.push(`repo ${String(installationId)} ${String(repoId)}`);
    if (github.fail) return Promise.reject(new GitHubApiError("repos_http_500", 500));
    return Promise.resolve(github.repos.get(installationId)?.find((r) => r.id === repoId) ?? null);
  },
  async getBranch(installationId, fullName, branch) {
    github.calls.push(`branch ${String(installationId)} ${fullName} ${branch}`);
    await github.duringLookup?.();
    return github.head;
  },
};

const queued: string[] = [];
let queueDown = false;

const pipeline: PipelineQueue = {
  addBuilds: (ids) => {
    if (queueDown) return Promise.reject(new Error("redis is down"));
    queued.push(...ids);
    return Promise.resolve();
  },
  addDeployment: () => Promise.reject(new Error("not used")),
  ensureCleanupApp: () => Promise.reject(new Error("not used")),
  close: () => Promise.resolve(),
};

beforeEach(async () => {
  await dbClient.db.execute(
    sql`truncate users, sessions, github_installations, apps, env_vars, builds, build_logs, deployments, webhook_deliveries cascade`,
  );
  await redis.flushall();
  github.repos.clear();
  github.head = {
    name: "main",
    commitSha: HEAD_SHA,
    commitMessage: "Fix the login page",
    commitAuthor: "enes",
  };
  github.fail = false;
  github.calls.length = 0;
  github.duringLookup = null;
  queued.length = 0;
  queueDown = false;
});

// ---------------------------------------------------------------------------------------
// App under test

const config: Config = {
  nodeEnv: "test",
  logLevel: "debug",
  port: 0,
  publicUrl: PUBLIC_URL,
  baseDomain: "localhost",
  databaseUrl: "unused",
  redisUrl: "unused",
  encryptionKey: createSecretKey(randomBytes(32)),
  allowedGithubIds: new Set(["1001", "2002"]),
  sessionTtlHours: 1,
  github: {
    clientId: "unused",
    clientSecret: "unused",
    appId: 1,
    appSlug: "liman-test",
    webhookSecret: "webhook-secret-for-tests-0123",
    privateKey: createSecretKey(randomBytes(32)),
  },
};

const unusedAuth: GitHubAuth = {
  authorizeUrl: () => "https://github.test/authorize",
  withUser: () => Promise.reject(new Error("not used")),
};

function makeApp() {
  return createApp({
    logger: createLogger({ logLevel: "silent" }),
    registerRoutes: apiRoutes({
      config,
      db: dbClient.db,
      redis,
      github: unusedAuth,
      githubApp: fakeGitHubApp,
      sessions: createSessionStore(dbClient.db, { ttlHours: 1 }),
      envCipher: createEnvCipher(config.encryptionKey),
      pipeline,
      logHub: unusedLogHub,
    }),
  });
}

let counter = 0;

async function userWithSession(githubId: number) {
  counter += 1;
  const [user] = await dbClient.db
    .insert(users)
    .values({ githubId, login: `user-${String(counter)}` })
    .returning();
  if (!user) throw new Error("no user");
  const { token } = await createSessionStore(dbClient.db, { ttlHours: 1 }).create(user.id);
  return { user, cookie: `liman_session=${token}` };
}

async function addApp(ownerId: string, installationRef: string) {
  counter += 1;
  const [app] = await dbClient.db
    .insert(apps)
    .values({
      ownerId,
      installationRef,
      name: "Blog",
      subdomain: `blog-${String(counter)}`,
      repoId: REPO_ID,
      repoFullName: "enes/blog",
      branch: "main",
      port: 3000,
      healthPath: "/healthz",
    })
    .returning();
  if (!app) throw new Error("no app");
  return app;
}

async function setup() {
  const owner = await userWithSession(1001);
  const other = await userWithSession(2002);
  const githubInstallationId = 40_000 + counter;
  const [installation] = await dbClient.db
    .insert(githubInstallations)
    .values({
      installationId: githubInstallationId,
      ownerId: owner.user.id,
      accountLogin: "enes",
      accountType: "User",
    })
    .returning();
  if (!installation) throw new Error("no installation");
  github.repos.set(githubInstallationId, [
    { id: REPO_ID, name: "blog", fullName: "enes/blog", private: true, defaultBranch: "main" },
  ]);
  const app = await addApp(owner.user.id, installation.id);
  return { owner, other, installation, app };
}

async function addBuild(appId: string, status: BuildStatus, commitSha = "b".repeat(40)) {
  const [build] = await dbClient.db
    .insert(builds)
    .values({ appId, trigger: "push", commitSha, status })
    .returning();
  if (!build) throw new Error("no build");
  return build;
}

const appBuilds = (appId: string) =>
  dbClient.db.select().from(builds).where(eq(builds.appId, appId));

function post(appId: string, cookie: string, origin: string | null = PUBLIC_URL) {
  const req = request(makeApp()).post(`/api/apps/${appId}/builds`).set("Cookie", cookie);
  return origin === null ? req : req.set("Origin", origin);
}

const errorCode = (body: unknown) => apiErrorSchema.parse(body).error.code;

// ---------------------------------------------------------------------------------------

describe("POST /api/apps/:id/builds", () => {
  it("queues a manual build of the branch head and answers 202 with it", async () => {
    const { owner, installation, app } = await setup();

    const res = await post(app.id, owner.cookie).expect(202);

    const build = buildSchema.parse(res.body);
    expect(build).toMatchObject({
      appId: app.id,
      trigger: "manual",
      status: "queued",
      commitSha: HEAD_SHA,
      commitMessage: "Fix the login page",
      commitAuthor: "enes",
    });
    expect(queued).toEqual([build.id]);
    const rows = await appBuilds(app.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ trigger: "manual", deliveryId: null });
    expect(github.calls).toEqual([
      `repo ${String(installation.installationId)} ${String(REPO_ID)}`,
      `branch ${String(installation.installationId)} enes/blog main`,
    ]);
  });

  it("asks GitHub by repository ID and uses the current name after a rename", async () => {
    const { owner, installation, app } = await setup();
    github.repos.set(installation.installationId, [
      {
        id: REPO_ID,
        name: "journal",
        fullName: "enes/journal",
        private: true,
        defaultBranch: "main",
      },
    ]);
    await post(app.id, owner.cookie).expect(202);
    expect(github.calls.at(-1)).toBe(
      `branch ${String(installation.installationId)} enes/journal main`,
    );
  });

  it("builds a commit again that a push already built (the replay guard is push-only)", async () => {
    const { owner, app } = await setup();
    const failed = await addBuild(app.id, "failed", HEAD_SHA);

    const res = await post(app.id, owner.cookie).expect(202);

    const build = buildSchema.parse(res.body);
    expect(build.id).not.toBe(failed.id);
    expect(build.commitSha).toBe(HEAD_SHA);
    expect(await appBuilds(app.id)).toHaveLength(2);
  });

  it("cancels the queued build, flags running ones and leaves deploying alone (section 8)", async () => {
    const { owner, app } = await setup();
    const waiting = await addBuild(app.id, "queued", "1".repeat(40));
    const building = await addBuild(app.id, "building", "2".repeat(40));
    const deploying = await addBuild(app.id, "deploying", "3".repeat(40));

    await post(app.id, owner.cookie).expect(202);

    const status = new Map((await appBuilds(app.id)).map((b) => [b.id, b.status]));
    expect(status.get(waiting.id)).toBe("cancelled");
    expect(status.get(building.id)).toBe("building");
    expect(status.get(deploying.id)).toBe("deploying");
    expect(await redis.get(buildCancelKey(building.id))).toBe("1");
    expect(await redis.get(buildCancelKey(deploying.id))).toBeNull();
    expect(await redis.get(buildCancelKey(waiting.id))).toBeNull();
    expect([...status.values()].filter((s) => s === "queued")).toHaveLength(1);
  });

  it("allows one request per app per 10 seconds, counted per app", async () => {
    const { owner, installation, app } = await setup();
    const second = await addApp(owner.user.id, installation.id);

    await post(app.id, owner.cookie).expect(202);
    const limited = await post(app.id, owner.cookie).expect(429);
    expect(errorCode(limited.body)).toBe("rate_limited");
    const retryAfter = Number(limited.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(10);
    // The limited request did not reach GitHub.
    expect(github.calls).toHaveLength(2);
    // Another app of the same user has its own window.
    await post(second.id, owner.cookie).expect(202);

    // Once the window is over, the app can build again.
    await redis.del(`ratelimit:manual-build:${app.id}`);
    await post(app.id, owner.cookie).expect(202);
  });

  it("does not let another user build the app or use up its window", async () => {
    const { owner, other, app } = await setup();
    const res = await post(app.id, other.cookie).expect(403);
    expect(errorCode(res.body)).toBe("forbidden");
    await post(app.id, owner.cookie).expect(202);
    expect(await appBuilds(app.id)).toHaveLength(1);
  });

  it("answers 404 for an unknown app and 400 for a malformed ID", async () => {
    const { owner } = await setup();
    await post("00000000-0000-4000-8000-000000000000", owner.cookie).expect(404);
    await post("not-a-uuid", owner.cookie).expect(400);
  });

  it("needs a session and the panel's Origin", async () => {
    const { owner, app } = await setup();
    await request(makeApp())
      .post(`/api/apps/${app.id}/builds`)
      .set("Origin", PUBLIC_URL)
      .expect(401);
    const wrong = await post(app.id, owner.cookie, "http://evil.localhost").expect(403);
    expect(apiErrorSchema.parse(wrong.body).error.message).toBe("Origin not allowed");
    await post(app.id, owner.cookie, null).expect(403);
    expect(await appBuilds(app.id)).toHaveLength(0);
    expect(github.calls).toHaveLength(0);
  });

  it("answers 409 for an app that is being deleted", async () => {
    const { owner, app } = await setup();
    await dbClient.db.update(apps).set({ status: "deleting" }).where(eq(apps.id, app.id));
    const res = await post(app.id, owner.cookie).expect(409);
    expect(errorCode(res.body)).toBe("conflict");
    expect(await appBuilds(app.id)).toHaveLength(0);
  });

  it("answers 409 when the installation is suspended or uninstalled", async () => {
    const { owner, installation, app } = await setup();
    await dbClient.db
      .update(githubInstallations)
      .set({ suspendedAt: new Date() })
      .where(eq(githubInstallations.id, installation.id));
    const res = await post(app.id, owner.cookie).expect(409);
    expect(apiErrorSchema.parse(res.body).error.message).toMatch(/suspended/);
    expect(github.calls).toHaveLength(0);
  });

  it("answers 502 when GitHub fails, and creates nothing", async () => {
    const { owner, app } = await setup();
    github.fail = true;
    const res = await post(app.id, owner.cookie).expect(502);
    expect(errorCode(res.body)).toBe("upstream_failed");
    expect(await appBuilds(app.id)).toHaveLength(0);
    expect(queued).toHaveLength(0);
  });

  it("answers 409 when the repository left the installation or the branch is gone", async () => {
    const { owner, installation, app } = await setup();
    github.repos.set(installation.installationId, []);
    const noRepo = await post(app.id, owner.cookie).expect(409);
    expect(apiErrorSchema.parse(noRepo.body).error.message).toMatch(/repository/);

    await redis.flushall();
    github.repos.set(installation.installationId, [
      { id: REPO_ID, name: "blog", fullName: "enes/blog", private: true, defaultBranch: "main" },
    ]);
    github.head = null;
    const noBranch = await post(app.id, owner.cookie).expect(409);
    expect(apiErrorSchema.parse(noBranch.body).error.message).toMatch(/branch/);

    // GitHub redirects a renamed branch; that is not the app's branch any more.
    await redis.flushall();
    github.head = { name: "trunk", commitSha: HEAD_SHA, commitMessage: null, commitAuthor: null };
    await post(app.id, owner.cookie).expect(409);
    expect(await appBuilds(app.id)).toHaveLength(0);
  });

  it("keeps the build and answers 202 when the queue is down (the reconciler adds it)", async () => {
    const { owner, app } = await setup();
    queueDown = true;
    const res = await post(app.id, owner.cookie).expect(202);
    const build = buildSchema.parse(res.body);
    const [row] = await dbClient.db.select().from(builds).where(eq(builds.id, build.id));
    expect(row?.status).toBe("queued");
  });

  it("cuts a very long commit message", async () => {
    const { owner, app } = await setup();
    github.head = {
      name: "main",
      commitSha: HEAD_SHA,
      commitMessage: "x".repeat(5000),
      commitAuthor: null,
    };
    const res = await post(app.id, owner.cookie).expect(202);
    expect(buildSchema.parse(res.body).commitMessage).toHaveLength(2000);
  });

  it("answers 409 when the app is deleted during the GitHub calls", async () => {
    const { owner, app } = await setup();
    github.duringLookup = async () => {
      await dbClient.db.update(apps).set({ status: "deleting" }).where(eq(apps.id, app.id));
    };
    const res = await post(app.id, owner.cookie).expect(409);
    expect(apiErrorSchema.parse(res.body).error.message).toBe("App is being deleted");
    expect(await appBuilds(app.id)).toHaveLength(0);
    expect(queued).toHaveLength(0);
  });

  it("answers 409 and leaves the new branch's build alone when the branch changes meanwhile", async () => {
    const { owner, app } = await setup();
    let pushBuild = "";
    github.duringLookup = async () => {
      await dbClient.db.update(apps).set({ branch: "dev" }).where(eq(apps.id, app.id));
      pushBuild = (await addBuild(app.id, "queued", "d".repeat(40))).id;
    };
    const res = await post(app.id, owner.cookie).expect(409);
    expect(apiErrorSchema.parse(res.body).error.message).toMatch(/branch changed/);
    const rows = await appBuilds(app.id);
    expect(rows.map((b) => [b.id, b.status])).toEqual([[pushBuild, "queued"]]);
  });

  it("answers 409 when the installation is suspended during the GitHub calls", async () => {
    const { owner, installation, app } = await setup();
    github.duringLookup = async () => {
      await dbClient.db
        .update(githubInstallations)
        .set({ suspendedAt: new Date() })
        .where(eq(githubInstallations.id, installation.id));
    };
    const res = await post(app.id, owner.cookie).expect(409);
    expect(apiErrorSchema.parse(res.body).error.message).toMatch(/suspended/);
    expect(await appBuilds(app.id)).toHaveLength(0);
  });

  it("cuts a very long author name", async () => {
    const { owner, app } = await setup();
    github.head = {
      name: "main",
      commitSha: HEAD_SHA,
      commitMessage: null,
      commitAuthor: "a".repeat(1000),
    };
    const res = await post(app.id, owner.cookie).expect(202);
    expect(buildSchema.parse(res.body).commitAuthor).toHaveLength(255);
  });
});
