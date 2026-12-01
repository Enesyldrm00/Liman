/**
 * Rollback and redeploy jobs (ROADMAP 1.5) against a real Postgres with the fake Deployer:
 * no build, the same deploy step, one active deployment.
 */
import { apps, envVars } from "@liman/db";
import { eq } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeBuilder } from "../builders/fake.js";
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
import { STALE_MESSAGE } from "./deploy.js";
import {
  APP_DELETING_MESSAGE,
  SHUTDOWN_MESSAGE,
  runBuild,
  type PipelineDeps,
} from "./run-build.js";
import { runDeployment } from "./run-deployment.js";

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

function deps(): PipelineDeps {
  return {
    db: testDb.client.db,
    pool: testDb.client.pool,
    cancelFlags: { isSet: () => Promise.resolve(false) },
    builder: fakeBuilder.builder,
    deployer: fakeDeployer.deployer,
    logger: pino({ level: "silent" }),
    timing: { heartbeatMs: 50, cancelPollMs: 20, buildTimeoutMs: 5_000 },
    envCipher: testEnvCipher,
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
