/**
 * Integration tests for `POST /api/webhooks/github` against real Postgres and Redis
 * (Testcontainers). Deliveries are signed here with the test secret, exactly as GitHub
 * signs them, and the queue is a real BullMQ queue read back from Redis.
 */
import { randomUUID, createSecretKey, randomBytes } from "node:crypto";
import { Writable } from "node:stream";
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
  webhookDeliveries,
  type DbClient,
} from "@liman/db";
import {
  PIPELINE_JOB_OPTIONS,
  PIPELINE_QUEUE,
  buildCancelKey,
  type BuildStatus,
  type JobName,
  type PipelineJob,
} from "@liman/shared";
import { Queue } from "bullmq";
import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { unusedLogHub } from "../test/stubs.js";
import type { GitHubAuth } from "../auth/github.js";
import { createSessionStore } from "../auth/sessions.js";
import type { Config } from "../config/index.js";
import type { GitHubApp } from "@liman/github";
import { createLogger } from "../logger.js";
import { pipelineQueueFrom, type PipelineQueue } from "../queue.js";
import { apiRoutes } from "../routes/index.js";
import { signBody } from "./signature.js";

const SECRET = "webhook-secret-for-tests-0123";
const PATH = "/api/webhooks/github";
const GITHUB_INSTALLATION = 11;
const REPO = 501;

let pgContainer: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let dbClient: DbClient;
let redis: Redis;
let queue: Queue<PipelineJob, void, JobName>;

beforeAll(async () => {
  [pgContainer, redisContainer] = await Promise.all([
    new PostgreSqlContainer("postgres:18.6-alpine").start(),
    new RedisContainer("redis:8.10.3-alpine").start(),
  ]);
  dbClient = createDb(pgContainer.getConnectionUri());
  await runMigrations(dbClient.db);
  redis = new Redis(redisContainer.getConnectionUrl());
  queue = new Queue(PIPELINE_QUEUE, {
    connection: { url: redisContainer.getConnectionUrl() },
    defaultJobOptions: PIPELINE_JOB_OPTIONS,
  });
});

afterAll(async () => {
  await Promise.all([dbClient.close(), redis.quit(), queue.close()]);
  await Promise.all([pgContainer.stop(), redisContainer.stop()]);
});

const notUsed = () => Promise.reject(new Error("not used"));
const unusedAuth: GitHubAuth = { authorizeUrl: () => "https://github.test", withUser: notUsed };
const unusedGitHubApp: GitHubApp = {
  listRepos: notUsed,
  findInstalledRepo: notUsed,
  listBranches: notUsed,
  getBranch: notUsed,
};

const config: Config = {
  nodeEnv: "test",
  logLevel: "debug",
  port: 0,
  publicUrl: "http://liman.localhost",
  baseDomain: "localhost",
  databaseUrl: "unused",
  redisUrl: "unused",
  encryptionKey: createSecretKey(randomBytes(32)),
  allowedGithubIds: new Set(["1001"]),
  sessionTtlHours: 1,
  github: {
    clientId: "unused",
    clientSecret: "unused",
    appId: 1,
    appSlug: "liman-test",
    privateKey: createSecretKey(randomBytes(32)),
    webhookSecret: SECRET,
  },
};

let logLines: string[] = [];

function makeApp(pipeline: PipelineQueue = pipelineQueueFrom(queue)) {
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString());
      done();
    },
  });
  return createApp({
    logger: createLogger({ logLevel: "debug" }, destination),
    registerRoutes: apiRoutes({
      config,
      db: dbClient.db,
      redis,
      github: unusedAuth,
      githubApp: unusedGitHubApp,
      sessions: createSessionStore(dbClient.db, { ttlHours: 1 }),
      envCipher: createEnvCipher(config.encryptionKey),
      pipeline,
      logHub: unusedLogHub,
    }),
  });
}

type App = ReturnType<typeof makeApp>;

/** Sends a delivery the way GitHub does: JSON body, signature over the exact bytes. */
function deliver(
  app: App,
  event: string,
  payload: unknown,
  options: { deliveryId?: string; signature?: string | null } = {},
) {
  const body = Buffer.from(JSON.stringify(payload));
  const req = request(app)
    .post(PATH)
    .set("Content-Type", "application/json")
    .set("X-GitHub-Event", event)
    .set("X-GitHub-Delivery", options.deliveryId ?? randomUUID());
  const signature = options.signature === undefined ? signBody(SECRET, body) : options.signature;
  if (signature !== null) {
    req.set("X-Hub-Signature-256", signature);
  }
  // A string, not a Buffer: superagent JSON-encodes a Buffer sent as application/json.
  return req.send(body.toString("utf8"));
}

let shaCounter = 0;
const nextSha = () => (shaCounter++).toString(16).padStart(40, "0");

function pushPayload(extra: Record<string, unknown> = {}) {
  const after = nextSha();
  return {
    ref: "refs/heads/main",
    before: "0".repeat(40),
    after,
    deleted: false,
    repository: { id: REPO, full_name: "enes/repo-501" },
    installation: { id: GITHUB_INSTALLATION },
    head_commit: {
      id: after,
      message: "Fix the thing",
      author: { name: "Enes", username: "enes" },
    },
    ...extra,
  };
}

async function setup() {
  const [user] = await dbClient.db
    .insert(users)
    .values({ githubId: 1001, login: "enes" })
    .returning();
  if (!user) throw new Error("no user");
  const [installation] = await dbClient.db
    .insert(githubInstallations)
    .values({
      installationId: GITHUB_INSTALLATION,
      ownerId: user.id,
      accountLogin: "enes",
      accountType: "User",
    })
    .returning();
  if (!installation) throw new Error("no installation");
  return { user, installation, app: makeApp() };
}

let appCounter = 0;
async function addApp(
  ownerId: string,
  installationRef: string,
  extra: Partial<typeof apps.$inferInsert> = {},
) {
  appCounter += 1;
  const [row] = await dbClient.db
    .insert(apps)
    .values({
      ownerId,
      installationRef,
      name: `App ${String(appCounter)}`,
      subdomain: `app-${String(appCounter)}`,
      repoId: REPO,
      repoFullName: "enes/repo-501",
      branch: "main",
      port: 3000,
      ...extra,
    })
    .returning();
  if (!row) throw new Error("no app");
  return row;
}

async function addBuild(appId: string, status: BuildStatus) {
  const [row] = await dbClient.db
    .insert(builds)
    .values({
      appId,
      trigger: "push",
      commitSha: nextSha(),
      status,
    })
    .returning();
  if (!row) throw new Error("no build");
  return row;
}

const buildsOf = (appId: string) =>
  dbClient.db.select().from(builds).where(eq(builds.appId, appId)).orderBy(builds.queuedAt);
const count = {
  builds: () => dbClient.db.$count(builds),
  deliveries: () => dbClient.db.$count(webhookDeliveries),
};
const jobsInRedis = async () =>
  (await queue.getJobs(["waiting", "active", "completed", "failed", "delayed"])).map((job) => ({
    id: job.id,
    name: job.name,
    data: job.data,
  }));

beforeEach(async () => {
  await dbClient.db.execute(
    sql`truncate users, sessions, github_installations, apps, builds, webhook_deliveries cascade`,
  );
  await queue.obliterate({ force: true });
  await redis.flushdb();
  logLines = [];
});

// ---------------------------------------------------------------------------------------

describe("signature", () => {
  it.each([
    ["missing", null],
    ["made with another secret", signBody("another-secret-0123456789", Buffer.from("{}"))],
    ["malformed", "sha256=nothex"],
  ])("answers 401 and writes nothing when the signature is %s", async (_name, signature) => {
    const { installation, user } = await setup();
    await addApp(user.id, installation.id);
    const res = await deliver(makeApp(), "push", pushPayload(), { signature }).expect(401);
    expect(res.body).toEqual({ error: { code: "unauthenticated", message: "Invalid signature" } });
    expect(await count.builds()).toBe(0);
    expect(await count.deliveries()).toBe(0);
    expect(await jobsInRedis()).toEqual([]);
  });

  it("checks the raw bytes: the same JSON re-serialised does not verify", async () => {
    const { installation, user } = await setup();
    await addApp(user.id, installation.id);
    const payload = pushPayload();
    const compact = Buffer.from(JSON.stringify(payload));
    const pretty = Buffer.from(JSON.stringify(payload, null, 2));
    await request(makeApp())
      .post(PATH)
      .set("Content-Type", "application/json")
      .set("X-GitHub-Event", "push")
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-Hub-Signature-256", signBody(SECRET, compact))
      .send(pretty.toString("utf8"))
      .expect(401);
    expect(await count.builds()).toBe(0);
  });

  it("needs no Origin header and no session", async () => {
    const res = await deliver(makeApp(), "ping", { zen: "Design for failure." }).expect(200);
    expect(res.body).toEqual({ status: "pong" });
  });

  it("refuses a compressed body without reading it", async () => {
    await request(makeApp())
      .post(PATH)
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "gzip")
      .set("X-GitHub-Event", "push")
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-Hub-Signature-256", signBody(SECRET, Buffer.from("{}")))
      .send("not really gzip")
      .expect(415);
  });

  it("answers 401 to a malformed signature before reading a large body", async () => {
    const big = Buffer.alloc(26 * 1024 * 1024, 0x20).toString("utf8");
    // The server answers and closes before the upload is done, so the client sees either
    // the 401 or a reset connection. Never a 413: that would mean the body was buffered.
    const outcome = await request(makeApp())
      .post(PATH)
      .set("Content-Type", "application/json")
      .set("X-GitHub-Event", "push")
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-Hub-Signature-256", "sha256=nope")
      .send(big)
      .then(
        (res) => res.status,
        (error: unknown) => (error as { code?: string }).code,
      );
    expect([401, "ECONNRESET", "EPIPE"]).toContain(outcome);
  });

  it("answers 413 for a body over GitHub's 25 MB", async () => {
    const big = Buffer.alloc(25 * 1024 * 1024 + 1, 0x20);
    await request(makeApp())
      .post(PATH)
      .set("Content-Type", "application/json")
      .set("X-GitHub-Event", "push")
      .set("X-GitHub-Delivery", randomUUID())
      .set("X-Hub-Signature-256", signBody(SECRET, big))
      .send(big.toString("utf8"))
      .expect(413);
  });

  it("never logs the signature or the secret", async () => {
    await setup();
    await deliver(makeApp(), "push", pushPayload());
    const logs = logLines.join("\n");
    expect(logs).not.toContain(SECRET);
    expect(logs).not.toMatch(/sha256=[0-9a-f]{64}/);
  });
});

describe("routing", () => {
  it("answers 400 without a delivery ID, after the signature check", async () => {
    const body = Buffer.from("{}");
    await request(makeApp())
      .post(PATH)
      .set("X-GitHub-Event", "push")
      .set("X-Hub-Signature-256", signBody(SECRET, body))
      .send(body.toString("utf8"))
      .expect(400);
  });

  it("answers 202 for events Liman does not handle, and records nothing", async () => {
    const res = await deliver(makeApp(), "issues", { action: "opened" }).expect(202);
    expect(res.body).toEqual({ status: "ignored" });
    expect(await count.deliveries()).toBe(0);
  });

  it("answers 200 for installation_repositories", async () => {
    await deliver(makeApp(), "installation_repositories", {
      action: "added",
      installation: { id: GITHUB_INSTALLATION },
    }).expect(200);
  });

  it("answers 400 for a signed push it cannot read", async () => {
    await deliver(makeApp(), "push", { ref: 42 }).expect(400);
    expect(await count.deliveries()).toBe(0);
  });
});

describe("push", () => {
  it("queues a build for the matching app in one go", async () => {
    const { installation, user, app } = await setup();
    const target = await addApp(user.id, installation.id);
    const payload = pushPayload();
    const deliveryId = randomUUID();

    const res = await deliver(app, "push", payload, { deliveryId }).expect(200);
    expect(res.body).toEqual({ status: "queued", builds: 1, alreadyBuilt: 0 });

    const [build] = await buildsOf(target.id);
    expect(build).toMatchObject({
      status: "queued",
      trigger: "push",
      commitSha: payload.after,
      commitMessage: "Fix the thing",
      commitAuthor: "enes",
      deliveryId,
    });
    const [delivery] = await dbClient.db.select().from(webhookDeliveries);
    expect(delivery).toMatchObject({ deliveryId, event: "push" });
    expect(await jobsInRedis()).toEqual([
      { id: build?.id, name: "build", data: { buildId: build?.id } },
    ]);
  });

  it("answers 202 and records nothing for another branch (§14)", async () => {
    const { installation, user, app } = await setup();
    await addApp(user.id, installation.id);
    const res = await deliver(app, "push", pushPayload({ ref: "refs/heads/dev" })).expect(202);
    expect(res.body).toEqual({ status: "ignored", reason: "no_matching_app" });
    expect(await count.builds()).toBe(0);
    expect(await count.deliveries()).toBe(0);
  });

  it.each([
    ["a tag", { ref: "refs/tags/v1.0.0" }, "not_a_branch"],
    ["a branch deletion", { deleted: true, after: "0".repeat(40) }, "branch_deleted"],
    ["another repository", { repository: { id: 999 } }, "no_matching_app"],
    [
      "the same repository through another installation",
      { installation: { id: 77 } },
      "no_matching_app",
    ],
  ])("ignores %s", async (_name, extra, reason) => {
    const { installation, user, app } = await setup();
    await addApp(user.id, installation.id);
    const res = await deliver(app, "push", pushPayload(extra)).expect(202);
    expect(res.body).toEqual({ status: "ignored", reason });
    expect(await count.builds()).toBe(0);
  });

  it("skips an app that is being deleted", async () => {
    const { installation, user, app } = await setup();
    await addApp(user.id, installation.id, { status: "deleting" });
    await deliver(app, "push", pushPayload()).expect(202);
    expect(await count.builds()).toBe(0);
  });

  it("queues one build per app on the same repository and branch (scenario 9)", async () => {
    const { installation, user, app } = await setup();
    const a = await addApp(user.id, installation.id);
    const b = await addApp(user.id, installation.id);
    await addApp(user.id, installation.id, { branch: "dev" });
    const res = await deliver(app, "push", pushPayload()).expect(200);
    expect(res.body).toMatchObject({ builds: 2 });
    expect(await buildsOf(a.id)).toHaveLength(1);
    expect(await buildsOf(b.id)).toHaveLength(1);
    expect(await jobsInRedis()).toHaveLength(2);
  });

  it("builds once when the same delivery arrives twice (scenario 7, §14)", async () => {
    const { installation, user, app } = await setup();
    await addApp(user.id, installation.id);
    const payload = pushPayload();
    const deliveryId = randomUUID();
    await deliver(app, "push", payload, { deliveryId }).expect(200);
    const again = await deliver(app, "push", payload, { deliveryId }).expect(200);
    expect(again.body).toEqual({ status: "duplicate" });
    expect(await count.builds()).toBe(1);
  });

  it("keeps exactly one queued build when pushes for different commits arrive at once (scenario 1)", async () => {
    const { installation, user, app } = await setup();
    const target = await addApp(user.id, installation.id);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => deliver(app, "push", pushPayload())),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const rows = await buildsOf(target.id);
    expect(rows).toHaveLength(6);
    expect(rows.filter((r) => r.status === "queued")).toHaveLength(1);
    expect(rows.filter((r) => r.status === "cancelled")).toHaveLength(5);
  });

  it("builds a commit once when it arrives at once under several delivery IDs", async () => {
    const { installation, user, app } = await setup();
    await addApp(user.id, installation.id);
    const payload = pushPayload();
    await Promise.all(Array.from({ length: 6 }, () => deliver(app, "push", payload)));
    expect(await count.builds()).toBe(1);
  });

  it("builds once when two copies of a delivery arrive at the same time", async () => {
    const { installation, user, app } = await setup();
    await addApp(user.id, installation.id);
    const payload = pushPayload();
    const deliveryId = randomUUID();
    const results = await Promise.all([
      deliver(app, "push", payload, { deliveryId }),
      deliver(app, "push", payload, { deliveryId }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await count.builds()).toBe(1);
  });

  it("does not build a commit again when a signed body is replayed with a new delivery ID", async () => {
    const { installation, user, app } = await setup();
    await addApp(user.id, installation.id);
    const payload = pushPayload();
    await deliver(app, "push", payload).expect(200);
    const replay = await deliver(app, "push", payload).expect(200);
    expect(replay.body).toEqual({ status: "already_built", builds: 0, alreadyBuilt: 1 });
    expect(await count.builds()).toBe(1);
  });

  it("cancels the app's queued build in the same transaction (scenario 1)", async () => {
    const { installation, user, app } = await setup();
    const target = await addApp(user.id, installation.id);
    const old = await addBuild(target.id, "queued");
    await deliver(app, "push", pushPayload()).expect(200);

    const rows = await buildsOf(target.id);
    expect(rows.find((r) => r.id === old.id)).toMatchObject({ status: "cancelled" });
    expect(rows.find((r) => r.id === old.id)?.finishedAt).not.toBeNull();
    expect(rows.filter((r) => r.status === "queued")).toHaveLength(1);
    // The cancelled build gets no flag: it never started.
    expect(await redis.exists(buildCancelKey(old.id))).toBe(0);
  });

  it.each(["cloning", "building", "pushing"] as const)(
    "flags a %s build for the worker to cancel, after the commit (scenario 2)",
    async (status) => {
      const { installation, user, app } = await setup();
      const target = await addApp(user.id, installation.id);
      const running = await addBuild(target.id, status);
      await deliver(app, "push", pushPayload()).expect(200);

      const [row] = await dbClient.db.select().from(builds).where(eq(builds.id, running.id));
      expect(row?.status).toBe(status); // only the worker moves it on
      expect(await redis.get(buildCancelKey(running.id))).toBe("1");
      const ttl = await redis.ttl(buildCancelKey(running.id));
      expect(ttl).toBeGreaterThan(3500);
      expect(ttl).toBeLessThanOrEqual(3600);
    },
  );

  it("leaves a deploying build alone (scenario 3)", async () => {
    const { installation, user, app } = await setup();
    const target = await addApp(user.id, installation.id);
    const deploying = await addBuild(target.id, "deploying");
    await deliver(app, "push", pushPayload()).expect(200);
    const [row] = await dbClient.db.select().from(builds).where(eq(builds.id, deploying.id));
    expect(row?.status).toBe("deploying");
    expect(await redis.exists(buildCancelKey(deploying.id))).toBe(0);
  });

  it("keeps the builds and answers 200 when the queue is down (the reconciler adds them)", async () => {
    const { installation, user } = await setup();
    await addApp(user.id, installation.id);
    const broken: PipelineQueue = {
      addBuilds: () => Promise.reject(new Error("redis is down")),
      addDeployment: notUsed,
      ensureCleanupApp: notUsed,
      close: () => Promise.resolve(),
    };
    await deliver(makeApp(broken), "push", pushPayload()).expect(200);
    const [build] = await dbClient.db.select().from(builds);
    expect(build?.status).toBe("queued");
    expect(logLines.join("\n")).toContain("could not queue builds");
  });

  it("cuts a very long commit message", async () => {
    const { installation, user, app } = await setup();
    const target = await addApp(user.id, installation.id);
    await deliver(
      app,
      "push",
      pushPayload({ head_commit: { message: "x".repeat(10_000), author: { name: "Enes" } } }),
    ).expect(200);
    const [build] = await buildsOf(target.id);
    expect(build?.commitMessage).toHaveLength(2000);
    expect(build?.commitAuthor).toBe("Enes");
  });

  it("answers within 200 ms at p95", async () => {
    const { installation, user, app } = await setup();
    await addApp(user.id, installation.id);
    await deliver(app, "push", pushPayload()).expect(200); // warm up connections
    const times: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      const started = performance.now();
      await deliver(app, "push", pushPayload()).expect(200);
      times.push(performance.now() - started);
    }
    times.sort((x, y) => x - y);
    const p95 = times[Math.ceil(times.length * 0.95) - 1] ?? Infinity;
    console.info(`webhook push p95: ${p95.toFixed(1)} ms over ${String(times.length)} deliveries`);
    expect(p95).toBeLessThan(200);
  });
});

describe("installation events", () => {
  const event = (action: string, extra: Record<string, unknown> = {}) => ({
    action,
    installation: { id: GITHUB_INSTALLATION, app_id: 1, account: { id: 1001 }, ...extra },
    sender: { id: 1001 },
  });
  const installationRow = () =>
    dbClient.db
      .select()
      .from(githubInstallations)
      .where(eq(githubInstallations.installationId, GITHUB_INSTALLATION));

  it("marks the installation suspended and back", async () => {
    const { app } = await setup();
    const at = "2026-11-27T12:00:00Z";
    await deliver(app, "installation", event("suspend", { suspended_at: at })).expect(200);
    expect((await installationRow())[0]?.suspendedAt?.toISOString()).toBe(
      "2026-11-27T12:00:00.000Z",
    );
    await deliver(app, "installation", event("unsuspend")).expect(200);
    expect((await installationRow())[0]?.suspendedAt).toBeNull();
  });

  it("deletes a removed installation that no app uses", async () => {
    const { app } = await setup();
    const res = await deliver(app, "installation", event("deleted")).expect(200);
    expect(res.body).toEqual({ status: "deleted" });
    expect(await installationRow()).toHaveLength(0);
  });

  it("keeps a removed installation that apps use, marked unusable (ADR-0021)", async () => {
    const { app, installation, user } = await setup();
    const target = await addApp(user.id, installation.id);
    const res = await deliver(app, "installation", event("deleted")).expect(200);
    expect(res.body).toEqual({ status: "kept_for_apps" });
    const [row] = await installationRow();
    expect(row?.suspendedAt).not.toBeNull();
    const [still] = await dbClient.db.select().from(apps).where(eq(apps.id, target.id));
    expect(still?.status).toBe("active");
  });

  it("does not insert a new installation from a webhook (ADR-0002)", async () => {
    const res = await deliver(makeApp(), "installation", event("created")).expect(202);
    expect(res.body).toEqual({ status: "ignored" });
    expect(await dbClient.db.$count(githubInstallations)).toBe(0);
  });

  it("ignores an installation Liman does not know", async () => {
    await setup();
    await deliver(makeApp(), "installation", {
      action: "deleted",
      installation: { id: 999, app_id: 1, account: { id: 1001 } },
      sender: { id: 1001 },
    }).expect(202);
    expect(await dbClient.db.$count(githubInstallations)).toBe(1);
  });

  it("ignores an installation event for another GitHub App", async () => {
    const { app } = await setup();
    await deliver(app, "installation", event("deleted", { app_id: 999 })).expect(202);
    expect(await installationRow()).toHaveLength(1);
  });

  it("refuses another event's payload relabelled as installation (the event name is not signed)", async () => {
    const { app } = await setup();
    // A push payload carries only { id } under installation; installation events carry more.
    const relabelled = { action: "deleted", ...pushPayload() };
    await deliver(app, "installation", relabelled).expect(400);
    expect(await installationRow()).toHaveLength(1);
  });

  it("applies a delivery once", async () => {
    const { app } = await setup();
    const deliveryId = randomUUID();
    await deliver(app, "installation", event("suspend"), { deliveryId }).expect(200);
    await deliver(app, "installation", event("unsuspend")).expect(200);
    const replay = await deliver(app, "installation", event("suspend"), { deliveryId }).expect(200);
    expect(replay.body).toEqual({ status: "duplicate" });
    expect((await installationRow())[0]?.suspendedAt).toBeNull();
  });
});
