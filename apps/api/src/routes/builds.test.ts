/**
 * Integration tests for the build routes and the live log stream (ROADMAP 1.4, section 14)
 * against real Postgres and Redis. The worker is played by `emit`: it stores lines and then
 * publishes them, exactly like the worker's log writer. SSE is read over a real HTTP
 * connection.
 */
import { createSecretKey, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import {
  apps,
  buildLogs,
  builds,
  createDb,
  createEnvCipher,
  githubInstallations,
  runMigrations,
  sessions,
  users,
  type DbClient,
} from "@liman/db";
import {
  apiErrorSchema,
  buildCancelKey,
  buildLogChannel,
  buildPageSchema,
  buildSchema,
  logLineSchema,
  logPageSchema,
  type BuildLogMessage,
  type BuildStatus,
  type LogLine,
} from "@liman/shared";
import { eq, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import { pino } from "pino";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import type { GitHubAuth } from "../auth/github.js";
import { createSessionStore } from "../auth/sessions.js";
import type { Config } from "../config/index.js";
import type { GitHubApp } from "@liman/github";
import { createLogger } from "../logger.js";
import { LogHubClosedError, createLogHub, type LogHub } from "../logs/hub.js";
import type { LogStreamTiming } from "../logs/stream.js";
import { unusedPipeline } from "../test/stubs.js";
import { BUILD_PAGE_SIZE, cancelBuild } from "./builds.js";
import { apiRoutes } from "./index.js";

const PUBLIC_URL = "http://liman.localhost";
const OWNER_ID = 1001;
const OTHER_ID = 2002;

let pgContainer: StartedPostgreSqlContainer;
let redisContainer: StartedRedisContainer;
let dbClient: DbClient;
let redis: Redis;
let hub: LogHub;

beforeAll(async () => {
  [pgContainer, redisContainer] = await Promise.all([
    new PostgreSqlContainer("postgres:18.6-alpine").start(),
    new RedisContainer("redis:8.10.3-alpine").start(),
  ]);
  dbClient = createDb(pgContainer.getConnectionUri());
  await runMigrations(dbClient.db);
  redis = new Redis(redisContainer.getConnectionUrl());
  hub = createLogHub(new Redis(redisContainer.getConnectionUrl()), pino({ level: "silent" }));
});

afterAll(async () => {
  await Promise.all([dbClient.close(), redis.quit(), hub.close()]);
  await Promise.all([pgContainer.stop(), redisContainer.stop()]);
});

const servers: Server[] = [];

beforeEach(async () => {
  await dbClient.db.execute(
    sql`truncate users, sessions, github_installations, apps, env_vars, builds, build_logs, deployments, webhook_deliveries cascade`,
  );
  await redis.flushdb();
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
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
  allowedGithubIds: new Set([String(OWNER_ID), String(OTHER_ID)]),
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

const TIMING: LogStreamTiming = {
  heartbeatMs: 100,
  endGraceMs: 300,
  degradedPollMs: 100,
  writeTimeoutMs: 5_000,
};

function makeApp(logHub: LogHub = hub, shutdown?: AbortSignal, maxStreamsPerUser?: number) {
  return createApp({
    logger: createLogger({ logLevel: "silent" }),
    registerRoutes: apiRoutes({
      config,
      db: dbClient.db,
      redis,
      github: {} as GitHubAuth,
      githubApp: {} as GitHubApp,
      sessions: createSessionStore(dbClient.db, { ttlHours: 1 }),
      envCipher: createEnvCipher(config.encryptionKey),
      pipeline: unusedPipeline,
      logHub,
      logStreamTiming: TIMING,
      ...(shutdown ? { shutdown } : {}),
      ...(maxStreamsPerUser ? { maxStreamsPerUser } : {}),
    }),
  });
}

/** A listening server for SSE, closed after the test. */
async function listen(
  logHub: LogHub = hub,
  shutdown?: AbortSignal,
  maxStreamsPerUser?: number,
): Promise<string> {
  const server = makeApp(logHub, shutdown, maxStreamsPerUser).listen(0);
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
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

/** The owner, their app, and a session for someone else. */
async function setup() {
  const owner = await userWithSession(OWNER_ID);
  const other = await userWithSession(OTHER_ID);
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

async function addBuild(
  appId: string,
  status: BuildStatus = "building",
  extra: Partial<typeof builds.$inferInsert> = {},
) {
  const final = status === "succeeded" || status === "failed" || status === "cancelled";
  const [build] = await dbClient.db
    .insert(builds)
    .values({
      appId,
      trigger: "push",
      commitSha: "a".repeat(40),
      status,
      ...(status === "queued" ? {} : { startedAt: new Date(), heartbeatAt: new Date() }),
      ...(final ? { finishedAt: new Date(Date.now() - 60_000) } : {}),
      ...extra,
    })
    .returning();
  if (!build) throw new Error("no build");
  return build;
}

const line = (seq: number): LogLine => ({
  seq,
  stream: seq % 3 === 0 ? "stderr" : "stdout",
  line: `line ${String(seq)}`,
  ts: new Date().toISOString(),
});

/** What the worker does: store the lines, then publish them. */
async function emit(buildId: string, from: number, to: number) {
  const lines = Array.from({ length: to - from + 1 }, (_, i) => line(from + i));
  await dbClient.db.insert(buildLogs).values(
    lines.map((l) => ({
      buildId,
      seq: l.seq,
      stream: l.stream,
      line: l.line,
      ts: new Date(l.ts),
    })),
  );
  await publish(buildId, { type: "lines", lines });
}

async function publish(buildId: string, message: BuildLogMessage) {
  await redis.publish(buildLogChannel(buildId), JSON.stringify(message));
}

async function finishBuild(buildId: string, status: BuildStatus, sendEnd = true) {
  await dbClient.db
    .update(builds)
    .set({ status, finishedAt: new Date() })
    .where(eq(builds.id, buildId));
  if (sendEnd) await publish(buildId, { type: "end", status });
}

// ---------------------------------------------------------------------------------------
// SSE client

interface SseEvent {
  id?: string;
  event: string;
  data: string;
}

/** Opens the stream and collects its events until the server closes it. */
async function openStream(base: string, path: string, cookie: string, headers = {}) {
  const controller = new AbortController();
  const response = await fetch(`${base}${path}`, {
    headers: { Cookie: cookie, ...headers },
    signal: controller.signal,
  });
  const events: SseEvent[] = [];
  let comments = 0;
  const finished = (async () => {
    if (!response.body) return;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event: SseEvent = { event: "message", data: "" };
          let isEvent = false;
          for (const field of block.split("\n")) {
            if (field.startsWith(":")) comments += 1;
            else if (field.startsWith("id: ")) event.id = field.slice(4);
            else if (field.startsWith("event: ")) event.event = field.slice(7);
            else if (field.startsWith("data: ")) {
              event.data = field.slice(6);
              isEvent = true;
            }
          }
          if (isEvent) events.push(event);
        }
      }
    } catch {
      // Aborted by the test.
    }
  })();
  return {
    response,
    events,
    finished,
    comments: () => comments,
    close: () => {
      controller.abort();
    },
    lines: () =>
      events
        .filter((e) => e.event === "message")
        .map((e) => logLineSchema.parse(JSON.parse(e.data))),
    seqs() {
      return this.lines().map((l) => l.seq);
    },
    end: () => events.find((e) => e.event === "end"),
  };
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

const subscribers = async (buildId: string) =>
  ((await redis.pubsub("NUMSUB", buildLogChannel(buildId))) as [string, number])[1];

// ---------------------------------------------------------------------------------------

describe("GET /api/apps/:id/builds", () => {
  it("lists builds newest first, page by page", async () => {
    const { owner, app } = await setup();
    const base = Date.now();
    // 25 builds; two share a queued_at to check the tie-break on ID.
    for (let i = 0; i < 25; i += 1) {
      await addBuild(app.id, "succeeded", {
        queuedAt: new Date(base - (i === 24 ? 23 : i) * 1000),
      });
    }
    const server = makeApp();
    const first = await request(server)
      .get(`/api/apps/${app.id}/builds`)
      .set("Cookie", owner.cookie)
      .expect(200);
    const page1 = buildPageSchema.parse(first.body);
    expect(page1.items).toHaveLength(BUILD_PAGE_SIZE);
    expect(page1.nextCursor).not.toBeNull();
    const second = await request(server)
      .get(`/api/apps/${app.id}/builds?cursor=${String(page1.nextCursor)}`)
      .set("Cookie", owner.cookie)
      .expect(200);
    const page2 = buildPageSchema.parse(second.body);
    expect(page2.items).toHaveLength(5);
    expect(page2.nextCursor).toBeNull();

    const all = [...page1.items, ...page2.items];
    expect(new Set(all.map((b) => b.id)).size).toBe(25);
    const times = all.map((b) => Date.parse(b.queuedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it("is only for the app's owner", async () => {
    const { other, app } = await setup();
    await request(makeApp())
      .get(`/api/apps/${app.id}/builds`)
      .set("Cookie", other.cookie)
      .expect(403);
    await request(makeApp()).get(`/api/apps/${app.id}/builds`).expect(401);
  });

  it("rejects a cursor that is not a build ID", async () => {
    const { owner, app } = await setup();
    await request(makeApp())
      .get(`/api/apps/${app.id}/builds?cursor=abc`)
      .set("Cookie", owner.cookie)
      .expect(400);
  });
});

describe("GET /api/builds/:id", () => {
  it("returns the build to its owner only", async () => {
    const { owner, other, app } = await setup();
    const build = await addBuild(app.id, "failed", {
      failedStage: "building",
      errorMessage: "Image build failed",
    });
    const res = await request(makeApp())
      .get(`/api/builds/${build.id}`)
      .set("Cookie", owner.cookie)
      .expect(200);
    expect(buildSchema.parse(res.body)).toMatchObject({
      id: build.id,
      appId: app.id,
      status: "failed",
      failedStage: "building",
      errorMessage: "Image build failed",
    });
    await request(makeApp()).get(`/api/builds/${build.id}`).set("Cookie", other.cookie).expect(403);
    await request(makeApp()).get(`/api/builds/${build.id}`).expect(401);
    await request(makeApp())
      .get("/api/builds/00000000-0000-4000-8000-000000000000")
      .set("Cookie", owner.cookie)
      .expect(404);
    await request(makeApp()).get("/api/builds/nope").set("Cookie", owner.cookie).expect(400);
  });
});

describe("GET /api/builds/:id/logs", () => {
  it("pages through the stored lines with after_seq and limit", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    await emit(build.id, 1, 25);
    const page = async (query: string) =>
      logPageSchema.parse(
        (
          await request(makeApp())
            .get(`/api/builds/${build.id}/logs${query}`)
            .set("Cookie", owner.cookie)
            .expect(200)
        ).body,
      );
    const first = await page("?limit=10");
    expect(first.lines.map((l) => l.seq)).toEqual(range(1, 10));
    expect(first.lines[2]).toMatchObject({ stream: "stderr", line: "line 3" });
    expect(first.nextAfterSeq).toBe(10);
    const last = await page("?after_seq=20&limit=10");
    expect(last.lines.map((l) => l.seq)).toEqual(range(21, 25));
    expect(last.nextAfterSeq).toBeNull();
    expect((await page("")).lines).toHaveLength(25);
  });

  it("rejects a limit over 1000 and other users", async () => {
    const { owner, other, app } = await setup();
    const build = await addBuild(app.id);
    const res = await request(makeApp())
      .get(`/api/builds/${build.id}/logs?limit=1001`)
      .set("Cookie", owner.cookie)
      .expect(400);
    expect(apiErrorSchema.parse(res.body).error.code).toBe("validation_failed");
    await request(makeApp())
      .get(`/api/builds/${build.id}/logs`)
      .set("Cookie", other.cookie)
      .expect(403);
  });
});

describe("GET /api/builds/:id/logs/stream", () => {
  it("sends the history and end for a finished build, then closes", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    await emit(build.id, 1, 1500);
    await finishBuild(build.id, "succeeded", false);
    await dbClient.db
      .update(builds)
      .set({ finishedAt: new Date(Date.now() - 60_000) })
      .where(eq(builds.id, build.id));

    const stream = await openStream(
      await listen(),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get("content-type")).toMatch(/^text\/event-stream/);
    expect(stream.response.headers.get("cache-control")).toContain("no-transform");
    expect(stream.response.headers.get("content-encoding")).toBeNull();
    await stream.finished;
    expect(stream.seqs()).toEqual(range(1, 1500));
    expect(stream.events.filter((e) => e.event === "message").at(-1)?.id).toBe("1500");
    expect(JSON.parse(stream.end()?.data ?? "{}")).toEqual({ status: "succeeded" });
    expect(await subscribers(build.id)).toBe(0);
  });

  it("streams history and live lines without gaps or duplicates (section 14)", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    const base = await listen();
    // The worker writes 400 lines in small batches; clients connect at different points.
    const clients: Awaited<ReturnType<typeof openStream>>[] = [];
    for (let seq = 1; seq <= 400; seq += 5) {
      await emit(build.id, seq, seq + 4);
      if (seq % 100 === 1) {
        clients.push(await openStream(base, `/api/builds/${build.id}/logs/stream`, owner.cookie));
      }
      // Some publishes are repeated, as a retry would do; seq drops the copies.
      if (seq % 45 === 1) await publish(build.id, { type: "lines", lines: [line(seq)] });
    }
    await finishBuild(build.id, "succeeded");
    await Promise.all(clients.map((c) => c.finished));
    expect(clients).toHaveLength(4);
    for (const client of clients) {
      expect(client.seqs()).toEqual(range(1, 400));
      expect(JSON.parse(client.end()?.data ?? "{}")).toEqual({ status: "succeeded" });
    }
  });

  it("drops a line that is both in the table and in the buffer", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    await emit(build.id, 1, 3);
    // Lines 4–6 are stored and published right after the subscription, before the table
    // is read: they arrive both from the table and from the buffer.
    const racing: LogHub = {
      async subscribe(id, listener) {
        const unsubscribe = await hub.subscribe(id, listener);
        await emit(build.id, 4, 6);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return unsubscribe;
      },
      close: () => Promise.resolve(),
    };
    const stream = await openStream(
      await listen(racing),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await expect.poll(() => stream.seqs().length).toBe(6);
    await emit(build.id, 7, 8);
    await finishBuild(build.id, "failed");
    await stream.finished;
    expect(stream.seqs()).toEqual(range(1, 8));
  });

  it("resumes after Last-Event-ID, and after after_seq on the first request", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    await emit(build.id, 1, 10);
    await finishBuild(build.id, "succeeded", false);
    await dbClient.db
      .update(builds)
      .set({ finishedAt: new Date(Date.now() - 60_000) })
      .where(eq(builds.id, build.id));
    const base = await listen();
    const path = `/api/builds/${build.id}/logs/stream`;

    const resumed = await openStream(base, path, owner.cookie, { "Last-Event-ID": "7" });
    await resumed.finished;
    expect(resumed.seqs()).toEqual([8, 9, 10]);

    const fromQuery = await openStream(base, `${path}?after_seq=4`, owner.cookie);
    await fromQuery.finished;
    expect(fromQuery.seqs()).toEqual(range(5, 10));

    // The header wins: it is what a reconnecting browser sends.
    const both = await openStream(base, `${path}?after_seq=2`, owner.cookie, {
      "Last-Event-ID": "9",
    });
    await both.finished;
    expect(both.seqs()).toEqual([10]);
  });

  it.each(["abc", "", "0x10", "-1", "1.5", "3000000000"])(
    "rejects a Last-Event-ID of %j",
    async (value) => {
      const { owner, app } = await setup();
      const build = await addBuild(app.id);
      const res = await request(makeApp())
        .get(`/api/builds/${build.id}/logs/stream`)
        .set("Cookie", owner.cookie)
        .set("Last-Event-ID", value)
        .expect(400);
      expect(apiErrorSchema.parse(res.body).error.code).toBe("validation_failed");
    },
  );

  it("rejects an after_seq beyond the seq column (400, not a database error)", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    for (const path of ["logs", "logs/stream"]) {
      await request(makeApp())
        .get(`/api/builds/${build.id}/${path}?after_seq=3000000000`)
        .set("Cookie", owner.cookie)
        .expect(400);
    }
  });

  it("keeps every line when more live messages arrive than a client queues", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    await emit(build.id, 1, 3);
    // 60 single-line messages arrive before the history is read: far more than the
    // per-client queue holds, so the client falls behind and reads the table instead.
    const flooding: LogHub = {
      async subscribe(id, listener) {
        const unsubscribe = await hub.subscribe(id, listener);
        for (let seq = 4; seq <= 63; seq += 1) await emit(build.id, seq, seq);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return unsubscribe;
      },
      close: () => Promise.resolve(),
    };
    const stream = await openStream(
      await listen(flooding),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await expect.poll(() => stream.seqs().length).toBe(63);
    await emit(build.id, 64, 64);
    await finishBuild(build.id, "succeeded");
    await stream.finished;
    expect(stream.seqs()).toEqual(range(1, 64));
  });

  it("is only for the build's owner", async () => {
    const { other, app } = await setup();
    const build = await addBuild(app.id);
    await request(makeApp())
      .get(`/api/builds/${build.id}/logs/stream`)
      .set("Cookie", other.cookie)
      .expect(403);
    await request(makeApp()).get(`/api/builds/${build.id}/logs/stream`).expect(401);
  });

  it("sends heartbeats and ends a build that finished without an end message", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    const stream = await openStream(
      await listen(),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await expect.poll(() => stream.comments()).toBeGreaterThanOrEqual(2);
    // The reaper fails the build: no worker publishes end. A line stored without a publish
    // (lost publish) is picked up by the catch-up read.
    await dbClient.db
      .insert(buildLogs)
      .values({ buildId: build.id, seq: 1, stream: "system", line: "late" });
    await finishBuild(build.id, "failed", false);
    await stream.finished;
    expect(stream.seqs()).toEqual([1]);
    expect(JSON.parse(stream.end()?.data ?? "{}")).toEqual({ status: "failed" });
  });

  it("shares one Redis subscription between the clients of a build", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    const base = await listen();
    const path = `/api/builds/${build.id}/logs/stream`;
    const a = await openStream(base, path, owner.cookie);
    const b = await openStream(base, path, owner.cookie);
    await expect.poll(() => subscribers(build.id)).toBe(1);
    await emit(build.id, 1, 2);
    await expect
      .poll(() => [a.seqs(), b.seqs()])
      .toEqual([
        [1, 2],
        [1, 2],
      ]);
    a.close();
    b.close();
    await expect.poll(() => subscribers(build.id)).toBe(0);
  });

  it("falls back to reading the table when the subscription fails", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    const broken: LogHub = {
      subscribe: () => Promise.reject(new Error("redis down")),
      close: () => Promise.resolve(),
    };
    const stream = await openStream(
      await listen(broken),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await emit(build.id, 1, 3);
    await expect.poll(() => stream.seqs()).toEqual([1, 2, 3]);
    stream.close();
  });

  it("ends open streams when the hub closes (API shutdown)", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    const own = createLogHub(
      new Redis(redisContainer.getConnectionUrl()),
      pino({ level: "silent" }),
    );
    const stream = await openStream(
      await listen(own),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await expect.poll(() => subscribers(build.id)).toBe(1);
    await own.close();
    await stream.finished;
    expect(stream.end()).toBeUndefined();
  });

  it("ends a polling stream on shutdown too (it has no hub listener)", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    const broken: LogHub = {
      subscribe: () => Promise.reject(new Error("redis down")),
      close: () => Promise.resolve(),
    };
    const shutdown = new AbortController();
    const stream = await openStream(
      await listen(broken, shutdown.signal),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await expect.poll(() => stream.comments()).toBeGreaterThanOrEqual(1);
    shutdown.abort();
    await stream.finished;
    expect(stream.end()).toBeUndefined();
  });

  it("ends the stream once the session is gone (sign-out, revocation)", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    const stream = await openStream(
      await listen(),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await expect.poll(() => stream.comments()).toBeGreaterThanOrEqual(1);
    await dbClient.db.delete(sessions).where(eq(sessions.userId, owner.user.id));
    await stream.finished;
    expect(stream.end()).toBeUndefined();
  });

  it("limits open streams per user", async () => {
    const { owner, other, app } = await setup();
    const build = await addBuild(app.id);
    const base = await listen(hub, undefined, 2);
    const path = `/api/builds/${build.id}/logs/stream`;
    const a = await openStream(base, path, owner.cookie);
    const b = await openStream(base, path, owner.cookie);
    const third = await fetch(`${base}${path}`, { headers: { Cookie: owner.cookie } });
    expect(third.status).toBe(429);
    expect(apiErrorSchema.parse(await third.json()).error.code).toBe("rate_limited");
    // Another user is not affected (here a 403: not their build, but not a 429).
    const elsewhere = await fetch(`${base}${path}`, { headers: { Cookie: other.cookie } });
    expect(elsewhere.status).toBe(403);
    // A closed stream frees its place.
    a.close();
    await expect
      .poll(async () => {
        const next = await openStream(base, path, owner.cookie);
        next.close();
        return next.response.status;
      })
      .toBe(200);
    b.close();
  });

  it("does not fall back to polling when the hub is already closed", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id);
    const closed: LogHub = {
      subscribe: () => Promise.reject(new LogHubClosedError()),
      close: () => Promise.resolve(),
    };
    const stream = await openStream(
      await listen(closed),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await stream.finished;
    expect(stream.comments()).toBe(0);
  });

  it("resubscribes a build whose last client just left", async () => {
    const { app } = await setup();
    const build = await addBuild(app.id);
    const own = createLogHub(
      new Redis(redisContainer.getConnectionUrl()),
      pino({ level: "silent" }),
    );
    const got: BuildLogMessage[] = [];
    const ignore = { onMessage: () => undefined, onClose: () => undefined };
    for (let i = 0; i < 5; i += 1) {
      const remove = await own.subscribe(build.id, ignore);
      remove();
    }
    // Left and came back in the same tick: the UNSUBSCRIBE must not cut the new client off.
    const remove = await own.subscribe(build.id, ignore);
    remove();
    const unsubscribe = await own.subscribe(build.id, {
      onMessage: (message) => got.push(message),
      onClose: () => undefined,
    });
    await publish(build.id, { type: "end", status: "succeeded" });
    await expect.poll(() => got).toEqual([{ type: "end", status: "succeeded" }]);
    expect(await subscribers(build.id)).toBe(1);
    unsubscribe();
    await expect.poll(() => subscribers(build.id)).toBe(0);
    await own.close();
  });
});

describe("cancelBuild (scenario 5)", () => {
  const silent = pino({ level: "silent" });

  it("falls through to the flag when the worker claimed the build after it was read", async () => {
    const { app } = await setup();
    const build = await addBuild(app.id, "queued");
    // The API read `queued`; the worker claims it before the conditional UPDATE runs.
    await dbClient.db.update(builds).set({ status: "cloning" }).where(eq(builds.id, build.id));
    const result = await cancelBuild(dbClient.db, redis, build, silent);
    expect(result).toMatchObject({ kind: "flagged", build: { status: "cloning" } });
    expect(await redis.exists(buildCancelKey(build.id))).toBe(1);
    const [row] = await dbClient.db.select().from(builds).where(eq(builds.id, build.id));
    expect(row?.status).toBe("cloning");
  });

  it("answers conflict when the build was cancelled by someone else meanwhile", async () => {
    const { app } = await setup();
    const build = await addBuild(app.id, "queued");
    await dbClient.db
      .update(builds)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(builds.id, build.id));
    expect(await cancelBuild(dbClient.db, redis, build, silent)).toEqual({
      kind: "conflict",
      status: "cancelled",
    });
    expect(await redis.exists(buildCancelKey(build.id))).toBe(0);
  });
});

describe("POST /api/builds/:id/cancel", () => {
  const cancel = (id: string, cookie: string) =>
    request(makeApp())
      .post(`/api/builds/${id}/cancel`)
      .set("Cookie", cookie)
      .set("Origin", PUBLIC_URL);

  it("cancels a queued build and tells open streams", async () => {
    const { owner, app } = await setup();
    const build = await addBuild(app.id, "queued");
    const stream = await openStream(
      await listen(),
      `/api/builds/${build.id}/logs/stream`,
      owner.cookie,
    );
    await expect.poll(() => subscribers(build.id)).toBe(1);

    const res = await cancel(build.id, owner.cookie).expect(200);
    expect(buildSchema.parse(res.body)).toMatchObject({ status: "cancelled" });
    expect(res.body).toHaveProperty("finishedAt");
    await stream.finished;
    expect(JSON.parse(stream.end()?.data ?? "{}")).toEqual({ status: "cancelled" });
    expect(await redis.exists(buildCancelKey(build.id))).toBe(0);
  });

  it.each(["cloning", "building", "pushing"] as const)(
    "sets the cancel flag for a %s build (202)",
    async (status) => {
      const { owner, app } = await setup();
      const build = await addBuild(app.id, status);
      const res = await cancel(build.id, owner.cookie).expect(202);
      expect(buildSchema.parse(res.body).status).toBe(status);
      expect(await redis.ttl(buildCancelKey(build.id))).toBeGreaterThan(3500);
    },
  );

  it.each(["deploying", "succeeded", "failed", "cancelled"] as const)(
    "refuses to cancel a %s build (409)",
    async (status) => {
      const { owner, app } = await setup();
      const build = await addBuild(app.id, status);
      const res = await cancel(build.id, owner.cookie).expect(409);
      expect(apiErrorSchema.parse(res.body).error.code).toBe("conflict");
      expect(await redis.exists(buildCancelKey(build.id))).toBe(0);
    },
  );

  it("is only for the owner, and only from the panel's origin", async () => {
    const { owner, other, app } = await setup();
    const build = await addBuild(app.id, "queued");
    await cancel(build.id, other.cookie).expect(403);
    await request(makeApp())
      .post(`/api/builds/${build.id}/cancel`)
      .set("Cookie", owner.cookie)
      .set("Origin", "http://evil.localhost")
      .expect(403);
    const [row] = await dbClient.db.select().from(builds).where(eq(builds.id, build.id));
    expect(row?.status).toBe("queued");
  });
});
