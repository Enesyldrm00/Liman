/**
 * Deploy history, rollback and redeploy routes (ROADMAP 1.5, section 10) against a real
 * Postgres. The queue is a recorder: the worker side has its own tests.
 */
import { createSecretKey, randomBytes } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  apps,
  builds,
  createDb,
  createEnvCipher,
  deployments,
  githubInstallations,
  runMigrations,
  users,
  type DbClient,
} from "@liman/db";
import { deploymentPageSchema, deploymentSchema, type BuildStatus } from "@liman/shared";
import { eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { GitHubAuth } from "../auth/github.js";
import { createSessionStore } from "../auth/sessions.js";
import type { Config } from "../config/index.js";
import type { GitHubApp } from "@liman/github";
import { createLogger } from "../logger.js";
import type { PipelineQueue } from "../queue.js";
import { unusedLogHub } from "../test/stubs.js";
import { DEPLOYMENT_PAGE_SIZE } from "./deployments.js";
import { apiRoutes } from "./index.js";

const PUBLIC_URL = "http://liman.localhost";
const OWNER_ID = 1001;
const OTHER_ID = 2002;

let pgContainer: StartedPostgreSqlContainer;
let dbClient: DbClient;

beforeAll(async () => {
  pgContainer = await new PostgreSqlContainer("postgres:18.6-alpine").start();
  dbClient = createDb(pgContainer.getConnectionUri());
  await runMigrations(dbClient.db);
});

afterAll(async () => {
  await dbClient.close();
  await pgContainer.stop();
});

const queued: string[] = [];
let queueDown = false;

beforeEach(async () => {
  await dbClient.db.execute(
    sql`truncate users, sessions, github_installations, apps, env_vars, builds, build_logs, deployments, webhook_deliveries cascade`,
  );
  queued.length = 0;
  queueDown = false;
});

const config: Config = {
  nodeEnv: "test",
  logLevel: "debug",
  port: 0,
  publicUrl: PUBLIC_URL,
  baseDomain: "localhost",
  databaseUrl: "unused",
  redisUrl: "unused",
  encryptionKey: createSecretKey(randomBytes(32)),
  allowedGithubIds: new Set(["1001", "2002", "3003", "4004"]),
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

const pipeline: PipelineQueue = {
  addBuilds: () => Promise.reject(new Error("not used")),
  ensureCleanupApp: () => Promise.reject(new Error("not used")),
  addDeployment: (id) => {
    if (queueDown) return Promise.reject(new Error("redis is down"));
    queued.push(id);
    return Promise.resolve();
  },
  close: () => Promise.resolve(),
};

function makeApp() {
  return createApp({
    logger: createLogger({ logLevel: "silent" }),
    registerRoutes: apiRoutes({
      config,
      db: dbClient.db,
      redis: {} as Redis,
      github: {} as GitHubAuth,
      githubApp: {} as GitHubApp,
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

async function setup(ownerId = OWNER_ID, otherId = OTHER_ID) {
  const owner = await userWithSession(ownerId);
  const other = await userWithSession(otherId);
  const [installation] = await dbClient.db
    .insert(githubInstallations)
    .values({
      installationId: 40_000 + counter,
      ownerId: owner.user.id,
      accountLogin: "owner",
      accountType: "User",
    })
    .returning();
  if (!installation) throw new Error("no installation");
  const [app] = await dbClient.db
    .insert(apps)
    .values({
      ownerId: owner.user.id,
      installationRef: installation.id,
      name: "Blog",
      subdomain: `blog-${String(counter)}`,
      repoId: 501,
      repoFullName: "enes/blog",
      branch: "main",
      port: 3000,
      healthPath: "/healthz",
    })
    .returning();
  if (!app) throw new Error("no app");
  return { owner, other, app };
}

let sha = 0;
const image = (appId: string, hex: string) =>
  `localhost:5000/liman/app-${appId}@sha256:${hex.repeat(64)}`;

/** A build, and with `deployment` a deployment of it in that status. */
async function addBuild(
  appId: string,
  status: BuildStatus,
  deployment?: "active" | "superseded",
  secondsAgo = 0,
) {
  sha += 1;
  const hex = (sha % 16).toString(16);
  const [build] = await dbClient.db
    .insert(builds)
    .values({
      appId,
      trigger: "push",
      commitSha: hex.repeat(40),
      commitMessage: `commit ${String(sha)}`,
      status,
      imageRef: status === "succeeded" ? image(appId, hex) : null,
      queuedAt: new Date(Date.now() - secondsAgo * 1000),
    })
    .returning();
  if (!build) throw new Error("no build");
  if (deployment) {
    await dbClient.db.insert(deployments).values({
      appId,
      buildId: build.id,
      kind: "build",
      status: deployment,
      imageRef: build.imageRef ?? image(appId, hex),
      createdAt: new Date(Date.now() - secondsAgo * 1000),
    });
  }
  return build;
}

const post = (appId: string, cookie: string, body: unknown) =>
  request(makeApp())
    .post(`/api/apps/${appId}/deployments`)
    .set("Cookie", cookie)
    .set("Origin", PUBLIC_URL)
    .send(body as object);

describe("POST /api/apps/:id/deployments", () => {
  it("records a pending rollback to an earlier build and queues its job (202)", async () => {
    const { owner, app } = await setup();
    const old = await addBuild(app.id, "succeeded", "superseded", 120);
    await addBuild(app.id, "succeeded", "active", 60);

    const res = await post(app.id, owner.cookie, { kind: "rollback", buildId: old.id }).expect(202);
    const body = deploymentSchema.parse(res.body);
    expect(body).toMatchObject({
      kind: "rollback",
      status: "pending",
      buildId: old.id,
      imageRef: old.imageRef,
      commitSha: old.commitSha,
      commitMessage: old.commitMessage,
    });
    expect(queued).toEqual([body.id]);
  });

  it("redeploys the live build", async () => {
    const { owner, app } = await setup();
    const live = await addBuild(app.id, "succeeded", "active");
    const res = await post(app.id, owner.cookie, { kind: "redeploy" }).expect(202);
    expect(res.body).toMatchObject({ kind: "redeploy", buildId: live.id, imageRef: live.imageRef });
  });

  it("refuses what cannot be deployed", async () => {
    const { owner, app } = await setup();
    const failed = await addBuild(app.id, "failed");
    const live = await addBuild(app.id, "succeeded", "active");
    const other = await setup(3003, 4004);
    const foreign = await addBuild(other.app.id, "succeeded");

    await post(app.id, owner.cookie, { kind: "rollback", buildId: failed.id }).expect(409);
    await post(app.id, owner.cookie, { kind: "rollback", buildId: live.id }).expect(409);
    await post(app.id, owner.cookie, { kind: "rollback", buildId: foreign.id }).expect(404);
    await post(other.app.id, other.owner.cookie, { kind: "redeploy" }).expect(409);
    await post(app.id, owner.cookie, { kind: "rollback" }).expect(400);
    await post(app.id, owner.cookie, { kind: "redeploy", buildId: live.id }).expect(400);
    await post(app.id, owner.cookie, { kind: "build" }).expect(400);
    expect(queued).toEqual([]);
    expect(
      await dbClient.db.select().from(deployments).where(eq(deployments.status, "pending")),
    ).toEqual([]);
  });

  it("allows one rollback or redeploy per app at a time, also when two arrive together", async () => {
    const { owner, app } = await setup();
    const old = await addBuild(app.id, "succeeded", "superseded", 120);
    await addBuild(app.id, "succeeded", "active", 60);

    const results = await Promise.all([
      post(app.id, owner.cookie, { kind: "rollback", buildId: old.id }),
      post(app.id, owner.cookie, { kind: "redeploy" }),
      post(app.id, owner.cookie, { kind: "rollback", buildId: old.id }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409, 409]);
    expect(queued).toHaveLength(1);
  });

  it("checks owner, Origin and app status", async () => {
    const { owner, other, app } = await setup();
    await addBuild(app.id, "succeeded", "active");
    await post(app.id, other.cookie, { kind: "redeploy" }).expect(403);
    await request(makeApp())
      .post(`/api/apps/${app.id}/deployments`)
      .set("Cookie", owner.cookie)
      .send({ kind: "redeploy" })
      .expect(403);
    await request(makeApp())
      .post(`/api/apps/${app.id}/deployments`)
      .set("Origin", PUBLIC_URL)
      .send({ kind: "redeploy" })
      .expect(401);

    await dbClient.db.update(apps).set({ status: "deleting" }).where(eq(apps.id, app.id));
    await post(app.id, owner.cookie, { kind: "redeploy" }).expect(409);
  });

  it("keeps the request when the queue is down; the worker's reconciler adds the job", async () => {
    const { owner, app } = await setup();
    await addBuild(app.id, "succeeded", "active");
    queueDown = true;
    await post(app.id, owner.cookie, { kind: "redeploy" }).expect(202);
    const pending = await dbClient.db
      .select()
      .from(deployments)
      .where(eq(deployments.status, "pending"));
    expect(pending).toHaveLength(1);
  });
});

describe("GET /api/apps/:id/deployments", () => {
  it("lists the history newest first, with the commit, in pages", async () => {
    const { owner, other, app } = await setup();
    for (let i = 0; i < DEPLOYMENT_PAGE_SIZE + 2; i += 1) {
      await addBuild(
        app.id,
        "succeeded",
        i === DEPLOYMENT_PAGE_SIZE + 1 ? "active" : "superseded",
        1000 - i,
      );
    }
    const first = deploymentPageSchema.parse(
      (
        await request(makeApp())
          .get(`/api/apps/${app.id}/deployments`)
          .set("Cookie", owner.cookie)
          .expect(200)
      ).body,
    );
    expect(first.items).toHaveLength(DEPLOYMENT_PAGE_SIZE);
    expect(first.items[0]?.status).toBe("active");
    expect(first.items[0]?.commitMessage).toBe(`commit ${String(sha)}`);
    expect(first.nextCursor).not.toBeNull();

    const second = deploymentPageSchema.parse(
      (
        await request(makeApp())
          .get(`/api/apps/${app.id}/deployments`)
          .query({ cursor: first.nextCursor })
          .set("Cookie", owner.cookie)
          .expect(200)
      ).body,
    );
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    const ids = [...first.items, ...second.items].map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);

    await request(makeApp())
      .get(`/api/apps/${app.id}/deployments`)
      .set("Cookie", other.cookie)
      .expect(403);
    await request(makeApp())
      .get(`/api/apps/${app.id}/deployments`)
      .query({ cursor: "nope" })
      .set("Cookie", owner.cookie)
      .expect(400);
  });
});
