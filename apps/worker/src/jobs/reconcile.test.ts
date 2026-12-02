/** Startup reconcile (ROADMAP section 9) against a real Postgres with the fake Deployer. */
import { apps, envVars } from "@liman/db";
import { eq } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeBuilder } from "../builders/fake.js";
import { createFakeDeployer } from "../deployers/fake.js";
import { acquireAppLock } from "../pipeline/deploy-lock.js";
import { runBuild, type PipelineDeps } from "../pipeline/run-build.js";
import {
  deploymentsOf,
  seedApp,
  seedBuild,
  startTestDb,
  testEnvCipher,
  truncateAll,
  type TestDb,
} from "../test/db.js";
import { reconcileApps } from "./reconcile.js";

let testDb: TestDb;
const fakeBuilder = createFakeBuilder();
const fakeDeployer = createFakeDeployer();
const silent = pino({ level: "silent" });
const never = () => new AbortController().signal;

beforeAll(async () => {
  testDb = await startTestDb();
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await truncateAll(testDb.client);
  fakeDeployer.reset();
});

const deps = () => ({
  db: testDb.client.db,
  pool: testDb.client.pool,
  deployer: fakeDeployer.deployer,
  envCipher: testEnvCipher,
  logger: silent,
});

function pipeline(): PipelineDeps {
  return {
    ...deps(),
    cancelFlags: { isSet: () => Promise.resolve(false) },
    builder: fakeBuilder.builder,
    timing: { heartbeatMs: 50, cancelPollMs: 20, buildTimeoutMs: 5_000 },
  };
}

/** An app with a succeeded build; returns the active deployment's ID. */
async function liveApp() {
  const { app } = await seedApp(testDb.client);
  const build = await seedBuild(testDb.client, app.id);
  expect(await runBuild(pipeline(), build.id, never())).toBe("succeeded");
  const [deployment] = await deploymentsOf(testDb.client, app.id);
  return { app, deploymentId: deployment?.id ?? "" };
}

describe("startup reconcile", () => {
  it("starts the container of an active deployment that is gone, with the current env", async () => {
    const { app, deploymentId } = await liveApp();
    await testDb.client.db.insert(envVars).values({
      appId: app.id,
      key: "MODE",
      valueEnc: testEnvCipher.encrypt(app.id, "MODE", "prod"),
    });
    fakeDeployer.containers.clear(); // the host rebooted and the container was removed

    const summary = await reconcileApps(deps());
    expect(summary).toEqual({ restarted: 1, removed: 0, skipped: 0 });
    expect(fakeDeployer.containers.get(deploymentId)).toEqual({ appId: app.id, running: true });
    expect(fakeDeployer.serving.get(app.id)).toBe(deploymentId);

    // Nothing to do the second time.
    expect(await reconcileApps(deps())).toEqual({ restarted: 0, removed: 0, skipped: 0 });
  });

  it("removes containers of deployments that are not live, and of apps that are gone", async () => {
    const { app, deploymentId } = await liveApp();
    fakeDeployer.containers.set("leftover-of-a-crashed-deploy", { appId: app.id, running: true });
    fakeDeployer.containers.set("orphan", {
      appId: "0b1e9f3a-6a51-4f7e-9d43-3f2c7f6f1a00",
      running: true,
    });

    const summary = await reconcileApps(deps());
    expect(summary.removed).toBe(2);
    expect([...fakeDeployer.containers.keys()]).toEqual([deploymentId]);
  });

  it("leaves apps whose deploy is under way, and apps being deleted", async () => {
    const busy = await liveApp();
    const deleting = await liveApp();
    await testDb.client.db
      .update(apps)
      .set({ status: "deleting" })
      .where(eq(apps.id, deleting.app.id));
    fakeDeployer.containers.clear();

    const lock = await acquireAppLock(testDb.client.pool, busy.app.id, { signal: never() });
    try {
      expect(await reconcileApps(deps())).toEqual({ restarted: 0, removed: 0, skipped: 2 });
    } finally {
      await lock.release();
    }
    expect(fakeDeployer.containers.size).toBe(0);
  });
});
