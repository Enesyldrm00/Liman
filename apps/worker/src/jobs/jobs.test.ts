/**
 * The BullMQ worker, the reaper and the reconciler against real Postgres and Redis
 * (Testcontainers), with the fake Builder and Deployer (ROADMAP section 14).
 */
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { PIPELINE_JOB_OPTIONS, PIPELINE_QUEUE, buildCancelKey } from "@liman/shared";
import { apps } from "@liman/db";
import { Queue, Worker } from "bullmq";
import { eq } from "drizzle-orm";
import { Redis } from "ioredis";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeBuilder } from "../builders/fake.js";
import { createFakeDeployer } from "../deployers/fake.js";
import { SHUTDOWN_MESSAGE, type PipelineDeps } from "../pipeline/run-build.js";
import { WORKER_LOST_MESSAGE } from "../pipeline/transitions.js";
import {
  REDIS_IMAGE,
  deploymentsOf,
  getBuild,
  seedApp,
  seedBuild,
  seedRequest,
  startTestDb,
  testEnvCipher,
  truncateAll,
  type TestDb,
} from "../test/db.js";
import { createCancelFlags } from "./cancel-flags.js";
import { acquireAppLock } from "../pipeline/deploy-lock.js";
import {
  GIVE_UP_PENDING_AFTER_SECONDS,
  reconcilePendingDeployments,
  reconcileQueuedBuilds,
  runMaintenance,
  startMaintenance,
  type PipelineQueue,
} from "./maintenance.js";
import { startPipelineWorker, type PipelineWorker } from "./processor.js";

let testDb: TestDb;
let redisContainer: StartedRedisContainer;
let redis: Redis;
let queue: PipelineQueue;
const fakeBuilder = createFakeBuilder();
const fakeDeployer = createFakeDeployer();
const silent = pino({ level: "silent" });
const workers: PipelineWorker[] = [];

const connection = () => ({ url: redisContainer.getConnectionUrl(), maxRetriesPerRequest: null });

beforeAll(async () => {
  [testDb, redisContainer] = await Promise.all([
    startTestDb(),
    new RedisContainer(REDIS_IMAGE).start(),
  ]);
  redis = new Redis(redisContainer.getConnectionUrl());
  queue = new Queue(PIPELINE_QUEUE, {
    connection: connection(),
    defaultJobOptions: PIPELINE_JOB_OPTIONS,
  });
});

afterAll(async () => {
  await Promise.all([queue.close(), redis.quit()]);
  await Promise.all([testDb.stop(), redisContainer.stop()]);
});

beforeEach(async () => {
  await Promise.all(workers.splice(0).map((worker) => worker.close(0)));
  await truncateAll(testDb.client);
  await redis.flushall();
  fakeBuilder.set({});
  fakeDeployer.reset();
});

function pipeline(): PipelineDeps {
  return {
    db: testDb.client.db,
    pool: testDb.client.pool,
    cancelFlags: createCancelFlags(redis),
    builder: fakeBuilder.builder,
    deployer: fakeDeployer.deployer,
    logger: silent,
    timing: { heartbeatMs: 50, cancelPollMs: 50, buildTimeoutMs: 10_000 },
    envCipher: testEnvCipher,
  };
}

function startWorker() {
  const worker = startPipelineWorker({
    connection: connection(),
    concurrency: 2,
    pipeline: pipeline(),
    logger: silent,
  });
  workers.push(worker);
  return worker;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 10_000) {
  const until = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`condition not met in ${String(ms)} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The job's return value: the processor returns a `BuildOutcome`; the queue types it `void`. */
const outcomeOf = (job: { returnvalue: unknown } | undefined) => job?.returnvalue;

const statusOf = (id: string) => getBuild(testDb.client, id).then((row) => row.status);

describe("pipeline worker", () => {
  it("processes a build job from the queue to succeeded", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    startWorker();
    await queue.add("build", { buildId: build.id }, { jobId: build.id });

    await waitFor(
      () => statusOf(build.id),
      (s) => s === "succeeded",
    );
    expect(await deploymentsOf(testDb.client, app.id)).toEqual([
      expect.objectContaining({ status: "active" }),
    ]);
    const job = await waitFor(
      () => queue.getJob(build.id),
      (j) => outcomeOf(j) === "succeeded",
    );
    expect(await job?.getState()).toBe("completed");
  });

  it("completes the job of a build cancelled while it waited, without building (scenario 1)", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "cancelled" });
    const runsBefore = fakeBuilder.runs.length;
    startWorker();
    await queue.add("build", { buildId: build.id }, { jobId: build.id });

    await waitFor(
      () => queue.getJob(build.id),
      (j) => outcomeOf(j) === "skipped",
    );
    expect(fakeBuilder.runs).toHaveLength(runsBefore);
  });

  it("stops a running build when the API sets its cancel flag (scenario 2)", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ hangIn: "building" });
    startWorker();
    await queue.add("build", { buildId: build.id }, { jobId: build.id });
    await waitFor(
      () => statusOf(build.id),
      (s) => s === "building",
    );

    await redis.set(buildCancelKey(build.id), "1", "EX", 3600);
    await waitFor(
      () => statusOf(build.id),
      (s) => s === "cancelled",
      2_000,
    );
  });

  it("removes an app being deleted: what runs first, then its rows (cleanup-app)", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    startWorker();
    await queue.add("build", { buildId: build.id }, { jobId: build.id });
    await waitFor(
      () => statusOf(build.id),
      (status) => status === "succeeded",
    );
    expect(fakeDeployer.serving.get(app.id)).toBeDefined();

    await testDb.client.db.update(apps).set({ status: "deleting" }).where(eq(apps.id, app.id));
    await queue.add("cleanup-app", { appId: app.id }, { jobId: app.id });
    const job = await waitFor(
      () => queue.getJob(app.id),
      (j) => j?.finishedOn !== undefined,
    );
    expect(outcomeOf(job)).toBe("removed");
    expect(fakeDeployer.serving.has(app.id)).toBe(false);
    expect([...fakeDeployer.containers.values()].filter((c) => c.appId === app.id)).toEqual([]);
    expect(await testDb.client.db.select().from(apps).where(eq(apps.id, app.id))).toEqual([]);
    expect(await deploymentsOf(testDb.client, app.id)).toEqual([]);
  });

  it("fails the cleanup job when containers cannot be removed, keeping the app row", async () => {
    const { app } = await seedApp(testDb.client, { status: "deleting" });
    const broken = {
      ...pipeline(),
      deployer: {
        ...fakeDeployer.deployer,
        removeApp: () => Promise.reject(new Error("daemon down")),
      },
    };
    workers.push(
      startPipelineWorker({
        connection: connection(),
        concurrency: 1,
        pipeline: broken,
        logger: silent,
      }),
    );
    await queue.add("cleanup-app", { appId: app.id }, { jobId: app.id });
    const job = await waitFor(
      () => queue.getJob(app.id),
      (j) => j?.failedReason !== undefined && j.failedReason !== "",
    );
    expect(job?.failedReason).toBe("daemon down");
    expect(await testDb.client.db.select().from(apps).where(eq(apps.id, app.id))).toHaveLength(1);
  });
});

describe("graceful shutdown", () => {
  it("lets a build that finishes within the grace period complete", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ stageMs: 150 });
    const worker = startWorker();
    await queue.add("build", { buildId: build.id }, { jobId: build.id });
    await waitFor(
      () => statusOf(build.id),
      (s) => s === "cloning",
    );

    await worker.close(5_000);
    expect(await statusOf(build.id)).toBe("succeeded");
  });

  it("fails builds still running when the grace period is over", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ hangIn: "pushing" });
    const worker = startWorker();
    await queue.add("build", { buildId: build.id }, { jobId: build.id });
    await waitFor(
      () => statusOf(build.id),
      (s) => s === "pushing",
    );

    const started = Date.now();
    await worker.close(300);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "pushing",
      errorMessage: SHUTDOWN_MESSAGE,
    });
  });

  it("takes no new jobs once closing", async () => {
    const { app } = await seedApp(testDb.client);
    const worker = startWorker();
    await worker.close(0);
    const build = await seedBuild(testDb.client, app.id);
    await queue.add("build", { buildId: build.id }, { jobId: build.id });
    await new Promise((r) => setTimeout(r, 300));
    expect(await statusOf(build.id)).toBe("queued");
  });
});

describe("reaper", () => {
  it("fails a build whose worker died, with 'worker lost' (scenario 6)", async () => {
    const { app } = await seedApp(testDb.client);
    // A worker claimed it and died: the heartbeat stopped 90 seconds ago.
    const build = await seedBuild(testDb.client, app.id, { status: "building", secondsAgo: 90 });

    await runMaintenance({ db: testDb.client.db, pool: testDb.client.pool, queue, logger: silent });

    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "building",
      errorMessage: WORKER_LOST_MESSAGE,
    });
  });

  it("lets BullMQ re-delivering the dead worker's job do nothing", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "building", secondsAgo: 90 });
    await runMaintenance({ db: testDb.client.db, pool: testDb.client.pool, queue, logger: silent });
    startWorker();
    await queue.add("build", { buildId: build.id }, { jobId: build.id });

    await waitFor(
      () => queue.getJob(build.id),
      (j) => outcomeOf(j) === "skipped",
    );
    expect(await statusOf(build.id)).toBe("failed");
  });
});

describe("reconciler (scenario 8)", () => {
  it("re-adds the job of a build that was committed but never queued", async () => {
    const { app } = await seedApp(testDb.client);
    const lost = await seedBuild(testDb.client, app.id, { secondsAgo: 45 });
    const fresh = await seedBuild(testDb.client, app.id, { secondsAgo: 1 });

    expect(await reconcileQueuedBuilds(testDb.client.db, queue)).toBe(1);
    expect(await queue.getJob(lost.id)).toMatchObject({
      name: "build",
      data: { buildId: lost.id },
    });
    expect(await queue.getJob(fresh.id)).toBeUndefined();

    // Adding again is harmless: the job ID is the build ID.
    expect(await reconcileQueuedBuilds(testDb.client.db, queue)).toBe(0);
    expect(await queue.getJobCounts("waiting")).toEqual({ waiting: 1 });

    startWorker();
    await waitFor(
      () => statusOf(lost.id),
      (s) => s === "succeeded",
    );
  });

  it("retries a job that failed before its build could be claimed", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { secondsAgo: 45 });
    await queue.add("build", { buildId: build.id }, { jobId: build.id });
    // A processor that crashed before the claim (e.g. Postgres unreachable): take the job
    // the way a worker does and fail it.
    const manual = new Worker(PIPELINE_QUEUE, null, { connection: connection() });
    const token = "test-lock";
    const taken = await manual.getNextJob(token);
    expect(taken).toBeDefined();
    await taken.moveToFailed(new Error("database unreachable"), token, false);
    await manual.close();
    expect(await (await queue.getJob(build.id))?.getState()).toBe("failed");

    expect(await reconcileQueuedBuilds(testDb.client.db, queue)).toBe(1);
    startWorker();
    await waitFor(
      () => statusOf(build.id),
      (s) => s === "succeeded",
    );
  });

  it("replaces a completed job whose build is still queued", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { secondsAgo: 45 });
    await queue.add("build", { buildId: build.id }, { jobId: build.id });
    const manual = new Worker(PIPELINE_QUEUE, null, { connection: connection() });
    const token = "test-lock";
    const taken = await manual.getNextJob(token);
    await taken.moveToCompleted("skipped", token, false);
    await manual.close();
    expect(await (await queue.getJob(build.id))?.getState()).toBe("completed");

    expect(await reconcileQueuedBuilds(testDb.client.db, queue)).toBe(1);
    expect(await (await queue.getJob(build.id))?.getState()).toBe("waiting");
  });

  it("keeps going when one build's job cannot be handled", async () => {
    const { app } = await seedApp(testDb.client);
    const broken = await seedBuild(testDb.client, app.id, { secondsAgo: 120 });
    const fine = await seedBuild(testDb.client, app.id, { secondsAgo: 60 });
    // A queue whose lookup fails for one build only (e.g. a concurrent retry).
    const flaky = Object.assign(Object.create(queue) as PipelineQueue, {
      getJob: (id: string) =>
        id === broken.id
          ? Promise.reject(new Error("Job is not in the failed state"))
          : queue.getJob(id),
    });

    expect(await reconcileQueuedBuilds(testDb.client.db, flaky)).toBe(1);
    expect(await queue.getJob(fine.id)).toBeDefined();
  });

  it("runs at startup and prunes the builder's leftovers", async () => {
    const { app } = await seedApp(testDb.client);
    const lost = await seedBuild(testDb.client, app.id, { secondsAgo: 45 });
    const prunesBefore = fakeBuilder.pruneCount();

    const stop = startMaintenance({
      db: testDb.client.db,
      pool: testDb.client.pool,
      queue,
      builder: fakeBuilder.builder,
      logger: silent,
    });
    await waitFor(
      () => queue.getJob(lost.id),
      (j) => j !== undefined,
    );
    await stop();
    expect(fakeBuilder.pruneCount()).toBe(prunesBefore + 1);
  });

  it("does not let a long prune hold up the reaper, and aborts it on stop", async () => {
    const { app } = await seedApp(testDb.client);
    const lost = await seedBuild(testDb.client, app.id, { status: "building", secondsAgo: 90 });
    let pruneAborted = false;
    const slowBuilder = {
      build: () => Promise.reject(new Error("not used")),
      prune: (signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            pruneAborted = true;
            reject(new Error("stopped"));
          });
        }),
    };

    const stop = startMaintenance({
      db: testDb.client.db,
      pool: testDb.client.pool,
      queue,
      builder: slowBuilder,
      logger: silent,
    });
    // The prune never finishes on its own, yet the reaper still ran.
    await waitFor(
      () => statusOf(lost.id),
      (s) => s === "failed",
      3_000,
    );

    const started = Date.now();
    await stop();
    expect(pruneAborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("rollback and redeploy jobs (1.5)", () => {
  /** An app with one succeeded build; returns it and its image. */
  async function liveApp() {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { secondsAgo: 60 });
    startWorker();
    await queue.add("build", { buildId: build.id }, { jobId: build.id });
    await waitFor(
      () => statusOf(build.id),
      (status) => status === "succeeded",
    );
    const [deployment] = await deploymentsOf(testDb.client, app.id);
    return { app, build, imageRef: deployment?.imageRef ?? "" };
  }

  const statusOfDeployment = async (appId: string, id: string) =>
    (await deploymentsOf(testDb.client, appId)).find((row) => row.id === id)?.status;

  it("processes a deploy job from the queue", async () => {
    const { app, build, imageRef } = await liveApp();
    const redeploy = await seedRequest(testDb.client, app.id, build.id, {
      kind: "redeploy",
      imageRef,
    });
    await queue.add("deploy", { deploymentId: redeploy.id }, { jobId: redeploy.id });
    await waitFor(
      () => statusOfDeployment(app.id, redeploy.id),
      (status) => status === "active",
    );
    expect(outcomeOf(await queue.getJob(redeploy.id))).toBe("deployed");
  });

  it("re-adds the job of a rollback whose job never reached Redis", async () => {
    const { app, build, imageRef } = await liveApp();
    const rollback = await seedRequest(testDb.client, app.id, build.id, {
      imageRef,
      secondsAgo: 40,
    });
    const result = await reconcilePendingDeployments({
      db: testDb.client.db,
      pool: testDb.client.pool,
      queue,
    });
    expect(result).toEqual({ requeued: 1, failed: 0 });
    await waitFor(
      () => statusOfDeployment(app.id, rollback.id),
      (status) => status === "active",
    );
  });

  it("gives up on a pending rollback nobody deploys, but not while its app is locked", async () => {
    const { app, build, imageRef } = await liveApp();
    await Promise.all(workers.splice(0).map((worker) => worker.close(0)));
    const old = GIVE_UP_PENDING_AFTER_SECONDS + 10;
    const rollback = await seedRequest(testDb.client, app.id, build.id, {
      imageRef,
      secondsAgo: old,
    });
    const deps = { db: testDb.client.db, pool: testDb.client.pool, queue };

    const lock = await acquireAppLock(testDb.client.pool, app.id, {
      signal: new AbortController().signal,
    });
    expect(await reconcilePendingDeployments(deps)).toEqual({ requeued: 0, failed: 0 });
    await lock.release();

    expect(await reconcilePendingDeployments(deps)).toEqual({ requeued: 0, failed: 1 });
    const row = (await deploymentsOf(testDb.client, app.id)).find((r) => r.id === rollback.id);
    expect(row).toMatchObject({ status: "failed", errorMessage: WORKER_LOST_MESSAGE });
  });
});
