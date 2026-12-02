/**
 * Rollback and redeploy jobs (ROADMAP 1.5) against a real Postgres with the fake Deployer:
 * no build, the same deploy step, one active deployment.
 */
import { apps, deployments, envVars, type Database } from "@liman/db";
import { eq, sql } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeBuilder } from "../builders/fake.js";
import type { Deployer } from "../deployers/deployer.js";
import { createFakeDeployer } from "../deployers/fake.js";
import {
  deploymentsOf,
  seedApp,
  seedBuild,
  seedRequest,
  startTestDb,
  testEnvCipher,
  truncateAll,
  type TestDb,
} from "../test/db.js";
import { LOCK_LOST_MESSAGE, STALE_MESSAGE } from "./deploy.js";
import {
  APP_DELETING_MESSAGE,
  SHUTDOWN_MESSAGE,
  runBuild,
  type PipelineDeps,
} from "./run-build.js";
import { runDeployment } from "./run-deployment.js";
import { finishRequestedDeployment } from "./transitions.js";

let testDb: TestDb;
const fakeBuilder = createFakeBuilder();
const fakeDeployer = createFakeDeployer();
const never = () => new AbortController().signal;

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
});

function deps(overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  return {
    db: testDb.client.db,
    pool: testDb.client.pool,
    cancelFlags: { isSet: () => Promise.resolve(false) },
    builder: fakeBuilder.builder,
    deployer: fakeDeployer.deployer,
    logger: pino({ level: "silent" }),
    timing: { heartbeatMs: 50, cancelPollMs: 20, buildTimeoutMs: 5_000 },
    envCipher: testEnvCipher,
    ...overrides,
  };
}

/** A deployer that runs `during` while the new version is up, before the database records it. */
function deployerWith(during: () => Promise<void>): Deployer {
  return {
    ...fakeDeployer.deployer,
    async deploy(spec, hooks) {
      const switched = await fakeDeployer.deployer.deploy(spec, hooks);
      await during();
      return switched;
    },
  };
}

/**
 * The database, with the next transaction failing once `arm` is called: before its COMMIT
 * ("before") or after it, as when the connection drops before the answer ("after").
 */
function flakyDb() {
  let mode: "off" | "before" | "after" = "off";
  const real = testDb.client.db;
  const db = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop !== "transaction" || mode === "off") {
        return Reflect.get(target, prop, receiver) as unknown;
      }
      const armed = mode;
      mode = "off";
      return async (...args: Parameters<Database["transaction"]>) => {
        if (armed === "after") await target.transaction(...args);
        throw new Error("Connection terminated unexpectedly");
      };
    },
  });
  return {
    db,
    arm: (when: "before" | "after") => {
      mode = when;
    },
  };
}

/** An app with two builds deployed one after the other: `old` superseded, `live` active. */
async function twoVersions() {
  const { app } = await seedApp(testDb.client);
  const old = await seedBuild(testDb.client, app.id, {
    commitSha: "1".repeat(40),
    secondsAgo: 120,
  });
  expect(await runBuild(deps(), old.id, never())).toBe("succeeded");
  const live = await seedBuild(testDb.client, app.id, {
    commitSha: "2".repeat(40),
    secondsAgo: 60,
  });
  expect(await runBuild(deps(), live.id, never())).toBe("succeeded");
  const rows = await deploymentsOf(testDb.client, app.id);
  const imageOf = (buildId: string) => rows.find((row) => row.buildId === buildId)?.imageRef ?? "";
  return { app, old, live, imageOf };
}

describe("rollback", () => {
  it("deploys an earlier build's image without building, and makes it the one active deployment", async () => {
    const { app, old, imageOf } = await twoVersions();
    const builds = fakeBuilder.runs.length;
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });

    expect(await runDeployment(deps(), rollback.id, never())).toBe("deployed");
    expect(fakeBuilder.runs).toHaveLength(builds);
    expect(fakeDeployer.deployed.at(-1)).toMatchObject({
      deploymentId: rollback.id,
      buildId: old.id,
      imageRef: imageOf(old.id),
    });
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.filter((row) => row.status === "active").map((row) => row.id)).toEqual([
      rollback.id,
    ]);
    expect(fakeDeployer.serving.get(app.id)).toBe(rollback.id);
  });

  it("runs with the env as it is now, not as it was at the build (ADR-0009)", async () => {
    const { app, old, imageOf } = await twoVersions();
    await testDb.client.db.insert(envVars).values({
      appId: app.id,
      key: "GREETING",
      valueEnc: testEnvCipher.encrypt(app.id, "GREETING", "merhaba"),
    });
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });
    await runDeployment(deps(), rollback.id, never());
    expect(fakeDeployer.deployed.at(-1)?.env).toEqual({ GREETING: "merhaba" });
  });

  it("keeps the live version when the rolled-back version is unhealthy", async () => {
    const { app, old, live, imageOf } = await twoVersions();
    const active = (await deploymentsOf(testDb.client, app.id)).find((r) => r.buildId === live.id);
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });
    fakeDeployer.set({ failWith: "Health check failed" });

    expect(await runDeployment(deps(), rollback.id, never())).toBe("failed");
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.find((row) => row.id === rollback.id)).toMatchObject({
      status: "failed",
      errorMessage: "Health check failed",
    });
    expect(rows.find((row) => row.status === "active")?.id).toBe(active?.id);
    expect(fakeDeployer.serving.get(app.id)).toBe(active?.id);
  });

  it("does nothing for a deployment that is no longer pending (a job handed out twice)", async () => {
    const { app, old, imageOf } = await twoVersions();
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });
    expect(await runDeployment(deps(), rollback.id, never())).toBe("deployed");
    const deployed = fakeDeployer.deployed.length;
    expect(await runDeployment(deps(), rollback.id, never())).toBe("skipped");
    expect(fakeDeployer.deployed).toHaveLength(deployed);
  });

  it("is dropped when a push queued after it is already live", async () => {
    const { app, old, imageOf } = await twoVersions();
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
      secondsAgo: 30,
    });
    const newer = await seedBuild(testDb.client, app.id, {
      commitSha: "3".repeat(40),
      secondsAgo: 10,
    });
    expect(await runBuild(deps(), newer.id, never())).toBe("succeeded");

    expect(await runDeployment(deps(), rollback.id, never())).toBe("failed");
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.find((row) => row.id === rollback.id)?.errorMessage).toBe(STALE_MESSAGE);
  });

  it("fails for an app being deleted, and on shutdown", async () => {
    const { app, old, imageOf } = await twoVersions();
    const first = await seedRequest(testDb.client, app.id, old.id, { imageRef: imageOf(old.id) });
    const shutdown = new AbortController();
    fakeDeployer.set({ delayMs: 5_000 });
    const running = runDeployment(deps(), first.id, shutdown.signal);
    setTimeout(() => {
      shutdown.abort();
    }, 100);
    expect(await running).toBe("failed");

    await testDb.client.db.update(apps).set({ status: "deleting" }).where(eq(apps.id, app.id));
    const second = await seedRequest(testDb.client, app.id, old.id, { imageRef: imageOf(old.id) });
    expect(await runDeployment(deps(), second.id, never())).toBe("failed");

    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.find((row) => row.id === first.id)?.errorMessage).toBe(SHUTDOWN_MESSAGE);
    expect(rows.find((row) => row.id === second.id)?.errorMessage).toBe(APP_DELETING_MESSAGE);
  });
});

describe("redeploy", () => {
  it("restarts the live build with the current env", async () => {
    const { app, live, imageOf } = await twoVersions();
    const redeploy = await seedRequest(testDb.client, app.id, live.id, {
      kind: "redeploy",
      imageRef: imageOf(live.id),
    });
    expect(await runDeployment(deps(), redeploy.id, never())).toBe("deployed");
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.filter((row) => row.status === "active").map((row) => row.id)).toEqual([
      redeploy.id,
    ]);
  });
});

describe("when the database does not take the new version (1.5 review)", () => {
  it("records nothing for a deployment that is no longer pending", async () => {
    const { app, old, imageOf } = await twoVersions();
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });
    await testDb.client.db
      .update(deployments)
      .set({ status: "failed" })
      .where(eq(deployments.id, rollback.id));
    const before = await deploymentsOf(testDb.client, app.id);

    expect(await finishRequestedDeployment(testDb.client.db, app.id, rollback.id)).toBe(false);
    // The supersede of the active one was rolled back with it.
    expect(await deploymentsOf(testDb.client, app.id)).toEqual(before);
  });

  it("sends traffic back when the reaper failed the rollback meanwhile", async () => {
    const { app, old, imageOf } = await twoVersions();
    const active = (await deploymentsOf(testDb.client, app.id)).find((r) => r.status === "active");
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });
    const racing = deployerWith(async () => {
      await testDb.client.db
        .update(deployments)
        .set({ status: "failed", errorMessage: "worker lost" })
        .where(eq(deployments.id, rollback.id));
    });

    expect(await runDeployment(deps({ deployer: racing }), rollback.id, never())).toBe("lost");
    expect(fakeDeployer.reverted).toEqual([rollback.id]);
    expect(fakeDeployer.serving.get(app.id)).toBe(active?.id);
    expect([...fakeDeployer.containers.keys()]).toEqual([active?.id]);
  });

  it("sends traffic back when the transaction fails before its commit", async () => {
    const { app, old, imageOf } = await twoVersions();
    const active = (await deploymentsOf(testDb.client, app.id)).find((r) => r.status === "active");
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });
    const flaky = flakyDb();
    const deployer = deployerWith(() => {
      flaky.arm("before");
      return Promise.resolve();
    });

    expect(await runDeployment(deps({ db: flaky.db, deployer }), rollback.id, never())).toBe(
      "failed",
    );
    expect(fakeDeployer.reverted).toEqual([rollback.id]);
    expect(fakeDeployer.serving.get(app.id)).toBe(active?.id);
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.find((row) => row.status === "active")?.id).toBe(active?.id);
  });

  it("keeps the new version when the commit went through but its answer was lost", async () => {
    const { app, old, imageOf } = await twoVersions();
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });
    const flaky = flakyDb();
    const deployer = deployerWith(() => {
      flaky.arm("after");
      return Promise.resolve();
    });

    expect(await runDeployment(deps({ db: flaky.db, deployer }), rollback.id, never())).toBe(
      "deployed",
    );
    expect(fakeDeployer.reverted).toEqual([]);
    expect(fakeDeployer.serving.get(app.id)).toBe(rollback.id);
    // The old version was retired, as after a normal deploy.
    expect([...fakeDeployer.containers.keys()]).toEqual([rollback.id]);
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.filter((row) => row.status === "active").map((row) => row.id)).toEqual([
      rollback.id,
    ]);
  });

  it("sends traffic back when the deploy lock's connection dropped", async () => {
    const { app, old, imageOf } = await twoVersions();
    const active = (await deploymentsOf(testDb.client, app.id)).find((r) => r.status === "active");
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
    });
    const dropLock = deployerWith(async () => {
      await testDb.client.db.execute(
        sql`select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and granted`,
      );
      // The lock's client learns about it from its socket.
      await new Promise((resolve) => setTimeout(resolve, 300));
    });

    expect(await runDeployment(deps({ deployer: dropLock }), rollback.id, never())).toBe("failed");
    expect(fakeDeployer.reverted).toEqual([rollback.id]);
    expect(fakeDeployer.serving.get(app.id)).toBe(active?.id);
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.find((row) => row.id === rollback.id)?.errorMessage).toBe(LOCK_LOST_MESSAGE);
  });

  it("makes a rollback wait for a running build's deploy, then drops it as stale", async () => {
    const { app, old, imageOf } = await twoVersions();
    const rollback = await seedRequest(testDb.client, app.id, old.id, {
      imageRef: imageOf(old.id),
      secondsAgo: 30,
    });
    const newer = await seedBuild(testDb.client, app.id, {
      commitSha: "3".repeat(40),
      secondsAgo: 10,
    });
    fakeDeployer.set({ delayMs: 400 });

    const build = runBuild(deps(), newer.id, never());
    // Starts while the build's deploy holds the app's lock.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const rolled = runDeployment(deps(), rollback.id, never());

    expect(await build).toBe("succeeded");
    expect(await rolled).toBe("failed");
    expect(fakeDeployer.maxConcurrent()).toBe(1);
    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.find((row) => row.id === rollback.id)?.errorMessage).toBe(STALE_MESSAGE);
    expect(rows.find((row) => row.status === "active")?.buildId).toBe(newer.id);
  });
});
