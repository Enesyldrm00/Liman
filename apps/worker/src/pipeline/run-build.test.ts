/**
 * The build pipeline against a real Postgres, with the fake Builder and Deployer
 * (ROADMAP section 14). Timings are shortened; the logic is the same as in production.
 */
import { apps, buildLogs, builds, envVars } from "@liman/db";
import type { BuildLogMessage } from "@liman/shared";
import { asc, eq } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Builder } from "../builders/builder.js";
import type { Deployer } from "../deployers/deployer.js";
import { createFakeBuilder } from "../builders/fake.js";
import { createFakeDeployer } from "../deployers/fake.js";
import { createBuildLogs } from "../logs/writer.js";
import { LOCK_WAIT_MESSAGE, STALE_MESSAGE } from "./deploy.js";
import {
  deploymentsOf,
  getBuild,
  seedApp,
  seedBuild,
  startTestDb,
  testEnvCipher,
  truncateAll,
  type TestDb,
} from "../test/db.js";
import {
  APP_DELETING_MESSAGE,
  CANCELLED_MESSAGE,
  ENV_DECRYPT_MESSAGE,
  INTERNAL_ERROR_MESSAGE,
  SHUTDOWN_MESSAGE,
  SUSPENDED_MESSAGE,
  runBuild,
  timeoutMessage,
  type PipelineDeps,
} from "./run-build.js";
import { WORKER_LOST_MESSAGE, reapLostBuilds } from "./transitions.js";

let testDb: TestDb;
const fakeBuilder = createFakeBuilder();
const fakeDeployer = createFakeDeployer();
const flags = new Set<string>();

beforeAll(async () => {
  testDb = await startTestDb();
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await truncateAll(testDb.client);
  fakeBuilder.set({});
  fakeDeployer.reset();
  flags.clear();
});

function deps(overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  return {
    db: testDb.client.db,
    pool: testDb.client.pool,
    cancelFlags: { isSet: (id) => Promise.resolve(flags.has(id)) },
    builder: fakeBuilder.builder,
    deployer: fakeDeployer.deployer,
    logger: pino({ level: "silent" }),
    timing: { heartbeatMs: 50, cancelPollMs: 20, buildTimeoutMs: 5_000 },
    envCipher: testEnvCipher,
    ...overrides,
  };
}

const never = () => new AbortController().signal;

/**
 * Reaper tests age the heartbeat by hand; a fast heartbeat would write it back before the
 * reaper looks. Losing the build is then noticed at the next beat, within half a second.
 */
const SLOW_HEARTBEAT = { heartbeatMs: 500, cancelPollMs: 20, buildTimeoutMs: 30_000 };

/** Waits until the build reaches `status` (polling the row). */
async function waitForStatus(id: string, status: string, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if ((await getBuild(testDb.client, id)).status === status) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`build ${id} never reached ${status}`);
}

/** A real log writer whose published messages are kept in memory. */
function recordedLogs() {
  const messages: BuildLogMessage[] = [];
  const store = createBuildLogs({
    db: testDb.client.db,
    publisher: {
      publish(_channel, message) {
        messages.push(JSON.parse(message) as BuildLogMessage);
        return Promise.resolve(1);
      },
    },
    logger: pino({ level: "silent" }),
    flushMs: 10,
  });
  return { store, messages };
}

const logLines = async (buildId: string) =>
  (
    await testDb.client.db
      .select()
      .from(buildLogs)
      .where(eq(buildLogs.buildId, buildId))
      .orderBy(asc(buildLogs.seq))
  ).map((row) => row.line);

describe("happy path", () => {
  it("goes queued → cloning → building → pushing → deploying → succeeded", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    const seen: string[] = [];
    fakeBuilder.set({ stageMs: 30 });
    // Each read is awaited and the loop is awaited before the test ends: a read still in
    // flight could otherwise resolve after the next test truncates the tables.
    const watching = { on: true };
    const watcher = (async () => {
      while (watching.on) {
        const row = await getBuild(testDb.client, build.id);
        if (seen.at(-1) !== row.status) seen.push(row.status);
        await new Promise((r) => setTimeout(r, 5));
      }
    })();

    const outcome = await runBuild(deps(), build.id, never());
    watching.on = false;
    await watcher;

    expect(outcome).toBe("succeeded");
    expect(seen).toEqual(expect.arrayContaining(["cloning", "building", "pushing"]));
    const row = await getBuild(testDb.client, build.id);
    expect(row).toMatchObject({ status: "succeeded", failedStage: null, errorMessage: null });
    expect(row.imageRef).toMatch(new RegExp(`/liman/app-${app.id}@sha256:[0-9a-f]{64}$`));
    expect(row.finishedAt).not.toBeNull();

    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows).toEqual([
      expect.objectContaining({ status: "active", kind: "build", imageRef: row.imageRef }),
    ]);
    expect(fakeDeployer.deployed.at(-1)).toMatchObject({
      appId: app.id,
      buildId: build.id,
      deploymentId: rows[0]?.id,
      imageRef: row.imageRef,
      port: 3000,
      healthPath: "/healthz",
    });
  });

  it("keeps a single active deployment across builds", async () => {
    const { app } = await seedApp(testDb.client);
    for (const sha of ["1", "2", "3"]) {
      const build = await seedBuild(testDb.client, app.id, { commitSha: sha.repeat(40) });
      expect(await runBuild(deps(), build.id, never())).toBe("succeeded");
    }
    const statuses = (await deploymentsOf(testDb.client, app.id)).map((row) => row.status);
    expect(statuses).toEqual(["superseded", "superseded", "active"]);
  });

  it("passes the build's commit, repository and installation to the builder", async () => {
    const { app, installation } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { commitSha: "c".repeat(40) });
    await runBuild(deps(), build.id, never());
    expect(fakeBuilder.runs.at(-1)).toEqual({
      buildId: build.id,
      appId: app.id,
      commitSha: "c".repeat(40),
      repo: { installationId: installation.installationId, repoId: app.repoId },
      maskSecrets: [],
    });
  });
});

describe("claim", () => {
  it("skips a build that is no longer queued (scenario 1: superseded before the worker got it)", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "cancelled" });
    const runsBefore = fakeBuilder.runs.length;

    expect(await runBuild(deps(), build.id, never())).toBe("skipped");
    expect(fakeBuilder.runs).toHaveLength(runsBefore);
    expect((await getBuild(testDb.client, build.id)).status).toBe("cancelled");
  });

  it("skips the second run when BullMQ hands the same job out twice", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    const outcomes = await Promise.all([
      runBuild(deps(), build.id, never()),
      runBuild(deps(), build.id, never()),
    ]);
    expect(outcomes.sort()).toEqual(["skipped", "succeeded"]);
    expect(await deploymentsOf(testDb.client, app.id)).toHaveLength(1);
  });

  it("cancels the build of an app that is being deleted", async () => {
    const { app } = await seedApp(testDb.client, { status: "deleting" });
    const build = await seedBuild(testDb.client, app.id);
    expect(await runBuild(deps(), build.id, never())).toBe("cancelled");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "cancelled",
      errorMessage: APP_DELETING_MESSAGE,
    });
  });

  it("fails in cloning when the installation is suspended", async () => {
    const { app } = await seedApp(testDb.client, { suspended: true });
    const build = await seedBuild(testDb.client, app.id);
    expect(await runBuild(deps(), build.id, never())).toBe("failed");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "cloning",
      errorMessage: SUSPENDED_MESSAGE,
    });
  });
});

describe("deploy lock and staleness (scenarios 3 and 4)", () => {
  it("lets a second build wait for the first deploy, then deploys it (scenario 3)", async () => {
    const { app } = await seedApp(testDb.client);
    const a = await seedBuild(testDb.client, app.id, { commitSha: "1".repeat(40), secondsAgo: 5 });
    const b = await seedBuild(testDb.client, app.id, { commitSha: "2".repeat(40) });
    fakeDeployer.set({ delayMs: 300 });
    const { store } = recordedLogs();

    const runA = runBuild(deps({ buildLogs: store }), a.id, never());
    await waitForStatus(a.id, "deploying");
    const runB = runBuild(deps({ buildLogs: store }), b.id, never());

    expect(await Promise.all([runA, runB])).toEqual(["succeeded", "succeeded"]);
    expect(fakeDeployer.maxConcurrent()).toBe(1);
    expect(await logLines(b.id)).toContain(LOCK_WAIT_MESSAGE);
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.map((row) => [row.buildId, row.status])).toEqual([
      [a.id, "superseded"],
      [b.id, "active"],
    ]);
  });

  it("does not deploy an older build once a newer one is live (scenario 4)", async () => {
    const { app } = await seedApp(testDb.client);
    const older = await seedBuild(testDb.client, app.id, {
      commitSha: "1".repeat(40),
      secondsAgo: 60,
    });
    const newer = await seedBuild(testDb.client, app.id, { commitSha: "2".repeat(40) });
    expect(await runBuild(deps(), newer.id, never())).toBe("succeeded");
    const deployedBefore = fakeDeployer.deployed.length;

    expect(await runBuild(deps(), older.id, never())).toBe("cancelled");
    expect(fakeDeployer.deployed).toHaveLength(deployedBefore);
    expect(await getBuild(testDb.client, older.id)).toMatchObject({
      status: "cancelled",
      errorMessage: STALE_MESSAGE,
    });
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.map((row) => [row.buildId, row.status])).toEqual([
      [newer.id, "active"],
      [older.id, "failed"],
    ]);
  });

  it("does not deploy the build of an app deleted while it was building", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ stageMs: 100 });
    const running = runBuild(deps(), build.id, never());
    await waitForStatus(build.id, "building");
    await testDb.client.db.update(apps).set({ status: "deleting" }).where(eq(apps.id, app.id));

    expect(await running).toBe("cancelled");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "cancelled",
      errorMessage: APP_DELETING_MESSAGE,
    });
    expect(await deploymentsOf(testDb.client, app.id)).toHaveLength(0);
  });

  it("re-checks the app under the lock: deleted while waiting for it", async () => {
    const { app } = await seedApp(testDb.client);
    const a = await seedBuild(testDb.client, app.id, { commitSha: "1".repeat(40), secondsAgo: 5 });
    const b = await seedBuild(testDb.client, app.id, { commitSha: "2".repeat(40) });
    fakeDeployer.set({ delayMs: 300 });
    const runA = runBuild(deps(), a.id, never());
    await waitForStatus(a.id, "deploying");
    const runB = runBuild(deps(), b.id, never());
    await waitForStatus(b.id, "deploying");
    await testDb.client.db.update(apps).set({ status: "deleting" }).where(eq(apps.id, app.id));

    expect(await Promise.all([runA, runB])).toEqual(["succeeded", "cancelled"]);
    expect((await getBuild(testDb.client, b.id)).errorMessage).toBe(APP_DELETING_MESSAGE);
    expect(fakeDeployer.deployed.map((spec) => spec.buildId)).not.toContain(b.id);
  });
});

describe("cancellation (scenario 2)", () => {
  it.each(["cloning", "building", "pushing"] as const)(
    "stops a build in %s within a second of the flag being set",
    async (stage) => {
      const { app } = await seedApp(testDb.client);
      const build = await seedBuild(testDb.client, app.id);
      fakeBuilder.set({ hangIn: stage });
      const running = runBuild(
        deps({ timing: { heartbeatMs: 50, cancelPollMs: 1_000, buildTimeoutMs: 60_000 } }),
        build.id,
        never(),
      );
      await waitForStatus(build.id, stage);

      const flaggedAt = Date.now();
      flags.add(build.id);
      expect(await running).toBe("cancelled");
      // ROADMAP section 8: at most one second.
      expect(Date.now() - flaggedAt).toBeLessThan(1_500);
      expect(await getBuild(testDb.client, build.id)).toMatchObject({
        status: "cancelled",
        failedStage: null,
        errorMessage: CANCELLED_MESSAGE,
      });
      expect(await deploymentsOf(testDb.client, app.id)).toHaveLength(0);
    },
  );

  it("checks the flag between steps too", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    flags.add(build.id);
    expect(await runBuild(deps(), build.id, never())).toBe("cancelled");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({ status: "cancelled" });
  });

  it("does not cancel a build in deploying (section 8: deploying is not cancellable)", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeDeployer.set({ delayMs: 300 });
    const running = runBuild(deps(), build.id, never());
    await waitForStatus(build.id, "deploying");
    flags.add(build.id);
    expect(await running).toBe("succeeded");
    expect((await getBuild(testDb.client, build.id)).status).toBe("succeeded");
    // The flag never reached the deploy, so a deployer that honours its signal finishes too.
    expect(fakeDeployer.signals.at(-1)?.aborted).toBe(false);
  });
});

describe("cancel flag errors", () => {
  it("does not fail a build when Redis cannot be read at a step boundary", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    const broken = { isSet: () => Promise.reject(new Error("ECONNREFUSED redis:6379")) };
    expect(await runBuild(deps({ cancelFlags: broken }), build.id, never())).toBe("succeeded");
  });
});

describe("failures", () => {
  it("records the stage and message of a failed step", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ failIn: { stage: "building", message: "Image build failed (exit code 1)" } });

    expect(await runBuild(deps(), build.id, never())).toBe("failed");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "building",
      errorMessage: "Image build failed (exit code 1)",
    });
  });

  it("fails with 'timeout' when clone, build and push take too long", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ hangIn: "building" });

    const outcome = await runBuild(
      deps({ timing: { heartbeatMs: 50, cancelPollMs: 20, buildTimeoutMs: 300 } }),
      build.id,
      never(),
    );

    expect(outcome).toBe("failed");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "building",
      errorMessage: timeoutMessage(0.3),
    });
  });

  it("keeps the previous deployment active when the deploy fails", async () => {
    const { app } = await seedApp(testDb.client);
    const first = await seedBuild(testDb.client, app.id, { commitSha: "1".repeat(40) });
    await runBuild(deps(), first.id, never());

    const second = await seedBuild(testDb.client, app.id, { commitSha: "2".repeat(40) });
    fakeDeployer.set({ failWith: "Health check failed: no healthy answer in 60 seconds" });
    expect(await runBuild(deps(), second.id, never())).toBe("failed");

    expect(await getBuild(testDb.client, second.id)).toMatchObject({
      status: "failed",
      failedStage: "deploying",
    });
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.map((row) => [row.buildId, row.status])).toEqual([
      [first.id, "active"],
      [second.id, "failed"],
    ]);
  });

  it("hides unexpected errors behind a generic message", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    const broken: Builder = {
      build: () => Promise.reject(new Error("token ghs_secret leaked in a library error")),
      prune: () => Promise.resolve(),
    };
    expect(await runBuild(deps({ builder: broken }), build.id, never())).toBe("failed");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      failedStage: "cloning",
      errorMessage: INTERNAL_ERROR_MESSAGE,
    });
  });

  it("keeps the old version serving when the new one fails its health check", async () => {
    const { app } = await seedApp(testDb.client);
    const first = await seedBuild(testDb.client, app.id, {
      commitSha: "1".repeat(40),
      secondsAgo: 5,
    });
    await runBuild(deps(), first.id, never());
    const [live] = await deploymentsOf(testDb.client, app.id);

    const second = await seedBuild(testDb.client, app.id, { commitSha: "2".repeat(40) });
    fakeDeployer.set({ failWith: "Health check failed" });
    expect(await runBuild(deps(), second.id, never())).toBe("failed");

    expect(fakeDeployer.serving.get(app.id)).toBe(live?.id);
    expect([...fakeDeployer.containers.keys()]).toEqual([live?.id]);
  });

  it("sends traffic back when the database no longer takes the new deployment", async () => {
    const { app } = await seedApp(testDb.client);
    const first = await seedBuild(testDb.client, app.id, {
      commitSha: "1".repeat(40),
      secondsAgo: 5,
    });
    await runBuild(deps(), first.id, never());
    const [live] = await deploymentsOf(testDb.client, app.id);

    const second = await seedBuild(testDb.client, app.id, { commitSha: "2".repeat(40) });
    // The build is taken away (as by the reaper) while the new version comes up, and the
    // slow heartbeat has not noticed yet: only the final transaction sees it.
    const racing: Deployer = {
      ...fakeDeployer.deployer,
      async deploy(spec, hooks) {
        await testDb.client.db
          .update(builds)
          .set({ status: "failed", failedStage: "deploying", errorMessage: "worker lost" })
          .where(eq(builds.id, second.id));
        return fakeDeployer.deployer.deploy(spec, hooks);
      },
    };
    expect(
      await runBuild(deps({ deployer: racing, timing: SLOW_HEARTBEAT }), second.id, never()),
    ).toBe("lost");
    expect(fakeDeployer.reverted).toHaveLength(1);
    expect(fakeDeployer.serving.get(app.id)).toBe(live?.id);
    expect([...fakeDeployer.containers.keys()]).toEqual([live?.id]);
  });

  it("stops the old version only after the new deployment is recorded", async () => {
    const { app } = await seedApp(testDb.client);
    const first = await seedBuild(testDb.client, app.id, {
      commitSha: "1".repeat(40),
      secondsAgo: 5,
    });
    await runBuild(deps(), first.id, never());
    const second = await seedBuild(testDb.client, app.id, { commitSha: "2".repeat(40) });
    await runBuild(deps(), second.id, never());

    const rows = await deploymentsOf(testDb.client, app.id);
    const active = rows.find((row) => row.status === "active");
    expect(fakeDeployer.serving.get(app.id)).toBe(active?.id);
    expect([...fakeDeployer.containers.keys()]).toEqual([active?.id]);
  });
});

describe("shutdown and lost builds", () => {
  it("fails a running build with 'worker shutdown' when the shutdown signal fires", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ hangIn: "building" });
    const shutdown = new AbortController();
    const running = runBuild(deps(), build.id, shutdown.signal);
    await waitForStatus(build.id, "building");

    shutdown.abort();
    expect(await running).toBe("failed");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "building",
      errorMessage: SHUTDOWN_MESSAGE,
    });
  });

  it("stops without touching the row once the reaper has failed the build (scenario 6)", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ hangIn: "building" });
    const running = runBuild(deps({ timing: SLOW_HEARTBEAT }), build.id, never());
    await waitForStatus(build.id, "building");

    // The worker looked dead to another worker's reaper (e.g. a long GC pause).
    await testDb.client.db
      .update(builds)
      .set({ heartbeatAt: new Date(Date.now() - 120_000) })
      .where(eq(builds.id, build.id));
    expect(await reapLostBuilds(testDb.client.db, 60)).toHaveLength(1);

    expect(await running).toBe("lost");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "building",
      errorMessage: WORKER_LOST_MESSAGE,
    });
  });

  it("fails a deploy still running when the shutdown grace is over", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeDeployer.set({ delayMs: 10_000 });
    const shutdown = new AbortController();
    const running = runBuild(deps(), build.id, shutdown.signal);
    await waitForStatus(build.id, "deploying");

    shutdown.abort();
    expect(await running).toBe("failed");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "deploying",
      errorMessage: SHUTDOWN_MESSAGE,
    });
    expect(await deploymentsOf(testDb.client, app.id)).toEqual([
      expect.objectContaining({ status: "failed", errorMessage: SHUTDOWN_MESSAGE }),
    ]);
  });

  it("stops the deployer once the reaper has taken the build", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    fakeDeployer.set({ delayMs: 10_000 });
    const running = runBuild(deps({ timing: SLOW_HEARTBEAT }), build.id, never());
    await waitForStatus(build.id, "deploying");

    await testDb.client.db
      .update(builds)
      .set({ heartbeatAt: new Date(Date.now() - 120_000) })
      .where(eq(builds.id, build.id));
    expect(await reapLostBuilds(testDb.client.db, 60)).toHaveLength(1);

    expect(await running).toBe("lost");
    expect(fakeDeployer.signals.at(-1)?.aborted).toBe(true);
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "deploying",
      errorMessage: WORKER_LOST_MESSAGE,
    });
  });
});

describe("build log", () => {
  async function addEnv(appId: string, key: string, value: string) {
    await testDb.client.db
      .insert(envVars)
      .values({ appId, key, valueEnc: testEnvCipher.encrypt(appId, key, value) });
  }

  it("stores the output with stage lines and publishes end after the final status", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);
    const { store, messages } = recordedLogs();
    expect(await runBuild(deps({ buildLogs: store }), build.id, never())).toBe("succeeded");

    expect(await logLines(build.id)).toEqual([
      "fake cloning",
      "▶ building",
      "fake building",
      "▶ pushing",
      "fake pushing",
      "▶ deploying",
      expect.stringContaining("fake deploy"),
      "✔ Build succeeded",
    ]);
    expect(messages.at(-1)).toEqual({ type: "end", status: "succeeded" });
    expect(messages.filter((m) => m.type === "end")).toHaveLength(1);
  });

  it("masks the app's env values in the output and passes them to the builder", async () => {
    const { app } = await seedApp(testDb.client);
    await addEnv(app.id, "API_TOKEN", "tok-123456789");
    const build = await seedBuild(testDb.client, app.id);
    fakeBuilder.set({ output: ["echo tok-123456789 done"] });
    const { store } = recordedLogs();
    await runBuild(deps({ buildLogs: store }), build.id, never());

    expect(await logLines(build.id)).toContain("echo **** done");
    expect((await logLines(build.id)).join(" ")).not.toContain("tok-123456789");
    expect(fakeBuilder.runs.at(-1)?.maskSecrets).toEqual(["tok-123456789"]);
  });

  it("fails the build when the env values cannot be decrypted", async () => {
    const { app } = await seedApp(testDb.client);
    // Encrypted for another app: the AAD does not match, like a changed key.
    const other = await seedApp(testDb.client);
    await testDb.client.db.insert(envVars).values({
      appId: app.id,
      key: "SECRET",
      valueEnc: testEnvCipher.encrypt(other.app.id, "SECRET", "value"),
    });
    const build = await seedBuild(testDb.client, app.id);
    const { store, messages } = recordedLogs();
    const runsBefore = fakeBuilder.runs.length;
    expect(await runBuild(deps({ buildLogs: store }), build.id, never())).toBe("failed");
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "cloning",
      errorMessage: ENV_DECRYPT_MESSAGE,
    });
    expect(fakeBuilder.runs).toHaveLength(runsBefore);
    expect(await logLines(build.id)).toEqual([ENV_DECRYPT_MESSAGE]);
    expect(messages.at(-1)).toEqual({ type: "end", status: "failed" });
  });

  it("records any other error while reading the env right away, not via the reaper", async () => {
    const { app } = await seedApp(testDb.client);
    await addEnv(app.id, "SECRET", "value-123");
    const build = await seedBuild(testDb.client, app.id);
    const broken = {
      ...testEnvCipher,
      decrypt: () => {
        throw new Error("unexpected");
      },
    };
    const { store, messages } = recordedLogs();
    expect(await runBuild(deps({ buildLogs: store, envCipher: broken }), build.id, never())).toBe(
      "failed",
    );
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "failed",
      failedStage: "cloning",
      errorMessage: INTERNAL_ERROR_MESSAGE,
    });
    expect(messages.at(-1)).toEqual({ type: "end", status: "failed" });
  });

  it("publishes end for a build cancelled because its app is being deleted", async () => {
    const { app } = await seedApp(testDb.client, { status: "deleting" });
    const build = await seedBuild(testDb.client, app.id);
    const { store, messages } = recordedLogs();
    expect(await runBuild(deps({ buildLogs: store }), build.id, never())).toBe("cancelled");
    expect(messages.at(-1)).toEqual({ type: "end", status: "cancelled" });
  });

  it("writes nothing for a build it did not claim", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "cancelled" });
    const { store, messages } = recordedLogs();
    expect(await runBuild(deps({ buildLogs: store }), build.id, never())).toBe("skipped");
    expect(messages).toEqual([]);
  });
});
