/** Conditional build transitions against a real Postgres (Testcontainers). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  deploymentsOf,
  digestRef,
  getBuild,
  seedApp,
  seedBuild,
  startTestDb,
  truncateAll,
  type TestDb,
} from "../test/db.js";
import {
  ERROR_MESSAGE_MAX_LENGTH,
  WORKER_LOST_MESSAGE,
  advanceBuild,
  cancelBuild,
  claimBuild,
  failBuild,
  finishDeploy,
  heartbeat,
  reapLostBuilds,
  staleQueuedBuilds,
  startDeploy,
} from "./transitions.js";

let testDb: TestDb;
const db = () => testDb.client.db;

beforeAll(async () => {
  testDb = await startTestDb();
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await truncateAll(testDb.client);
});

describe("claimBuild", () => {
  it("moves a queued build to cloning and starts its heartbeat at once", async () => {
    const { app, installation } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id);

    const claimed = await claimBuild(db(), build.id);

    expect(claimed).toEqual({
      id: build.id,
      appId: app.id,
      commitSha: build.commitSha,
      app: { status: "active", repoId: app.repoId, port: 3000, healthPath: "/healthz" },
      installation: { githubId: installation.installationId, suspended: false },
    });
    const row = await getBuild(testDb.client, build.id);
    expect(row.status).toBe("cloning");
    expect(row.startedAt).not.toBeNull();
    // Without this the reaper would not see a build whose worker died before its first beat.
    expect(row.heartbeatAt).not.toBeNull();
  });

  it("returns null for a build that is no longer queued (scenarios 1, 5, 6)", async () => {
    const { app } = await seedApp(testDb.client);
    const cancelled = await seedBuild(testDb.client, app.id, { status: "cancelled" });
    const queued = await seedBuild(testDb.client, app.id);

    expect(await claimBuild(db(), cancelled.id)).toBeNull();
    expect((await getBuild(testDb.client, cancelled.id)).status).toBe("cancelled");

    // Two workers handed the same job: exactly one wins.
    const results = await Promise.all([claimBuild(db(), queued.id), claimBuild(db(), queued.id)]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
  });

  it("lets exactly one of an API cancel and a worker claim win (scenario 5)", async () => {
    const { app } = await seedApp(testDb.client);
    for (let i = 0; i < 10; i += 1) {
      const build = await seedBuild(testDb.client, app.id);
      // The API's side of the race: its own conditional `queued → cancelled`.
      const apiCancel = testDb.client.pool
        .query("update builds set status = 'cancelled' where id = $1 and status = 'queued'", [
          build.id,
        ])
        .then((result) => result.rowCount === 1);
      const [cancelled, claimed] = await Promise.all([apiCancel, claimBuild(db(), build.id)]);

      // One winner, and the row agrees with it. The API, on losing, writes the flag.
      expect(cancelled !== (claimed !== null)).toBe(true);
      expect((await getBuild(testDb.client, build.id)).status).toBe(
        cancelled ? "cancelled" : "cloning",
      );
    }
  });

  it("reports a suspended installation and an app being deleted", async () => {
    const { app } = await seedApp(testDb.client, { suspended: true, status: "deleting" });
    const build = await seedBuild(testDb.client, app.id);
    const claimed = await claimBuild(db(), build.id);
    expect(claimed?.installation.suspended).toBe(true);
    expect(claimed?.app.status).toBe("deleting");
  });
});

describe("forward steps", () => {
  it("advance only from the expected status", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "cloning" });

    expect(await advanceBuild(db(), build.id, "building", "pushing")).toBe(false);
    expect(await advanceBuild(db(), build.id, "cloning", "building")).toBe(true);
    expect(await advanceBuild(db(), build.id, "cloning", "building")).toBe(false);
    expect(await advanceBuild(db(), build.id, "building", "pushing")).toBe(true);
    expect((await getBuild(testDb.client, build.id)).status).toBe("pushing");
  });

  it("heartbeat touches running builds only", async () => {
    const { app } = await seedApp(testDb.client);
    const running = await seedBuild(testDb.client, app.id, { status: "building", secondsAgo: 30 });
    const done = await seedBuild(testDb.client, app.id, { status: "succeeded", secondsAgo: 30 });

    expect(await heartbeat(db(), running.id)).toBe(true);
    expect(await heartbeat(db(), done.id)).toBe(false);
    const row = await getBuild(testDb.client, running.id);
    expect(Date.now() - (row.heartbeatAt?.getTime() ?? 0)).toBeLessThan(10_000);
  });
});

describe("failBuild and cancelBuild", () => {
  it("records the failed stage and a cut error message", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "building" });

    expect(await failBuild(db(), build.id, "cloning", "wrong stage")).toBe(false);
    expect(await failBuild(db(), build.id, "building", "x".repeat(5000))).toBe(true);

    const row = await getBuild(testDb.client, build.id);
    expect(row).toMatchObject({ status: "failed", failedStage: "building" });
    expect(row.errorMessage).toHaveLength(ERROR_MESSAGE_MAX_LENGTH);
    expect(row.finishedAt).not.toBeNull();
  });

  it("cancels only from the stage the worker saw", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "pushing" });

    expect(await cancelBuild(db(), build.id, "building", "cancelled")).toBe(false);
    expect(await cancelBuild(db(), build.id, "pushing", "cancelled by a newer push")).toBe(true);
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "cancelled",
      failedStage: null,
      errorMessage: "cancelled by a newer push",
    });
  });
});

describe("deploy transitions", () => {
  it("keeps exactly one active deployment and supersedes the previous one", async () => {
    const { app } = await seedApp(testDb.client);
    const ids: string[] = [];
    for (const hex of ["1", "2"]) {
      const build = await seedBuild(testDb.client, app.id, { status: "pushing" });
      const deploymentId = await startDeploy(db(), build, digestRef(app.id, hex));
      expect(deploymentId).not.toBeNull();
      expect(await getBuild(testDb.client, build.id)).toMatchObject({
        status: "deploying",
        imageRef: digestRef(app.id, hex),
      });
      expect(await finishDeploy(db(), build, deploymentId ?? "")).toBe(true);
      expect((await getBuild(testDb.client, build.id)).status).toBe("succeeded");
      ids.push(deploymentId ?? "");
    }

    const rows = await deploymentsOf(testDb.client, app.id);
    expect(rows.map((row) => [row.id, row.status])).toEqual([
      [ids[0], "superseded"],
      [ids[1], "active"],
    ]);
  });

  it("does nothing when the build left its stage", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "failed" });
    expect(await startDeploy(db(), build, digestRef(app.id))).toBeNull();
    expect(await deploymentsOf(testDb.client, app.id)).toHaveLength(0);

    const deploying = await seedBuild(testDb.client, app.id, { status: "pushing" });
    const deploymentId = await startDeploy(db(), deploying, digestRef(app.id));
    await failBuild(db(), deploying.id, "deploying", "health check failed");
    expect(await finishDeploy(db(), deploying, deploymentId ?? "")).toBe(false);
    // The pending deployment failed together with its build.
    expect(await deploymentsOf(testDb.client, app.id)).toEqual([
      expect.objectContaining({ status: "failed", errorMessage: "health check failed" }),
    ]);
  });
});

describe("reaper and reconciler", () => {
  it("fails running builds with a stale heartbeat, keeping the stage they were in", async () => {
    const { app } = await seedApp(testDb.client);
    const lost = await seedBuild(testDb.client, app.id, { status: "building", secondsAgo: 90 });
    const alive = await seedBuild(testDb.client, app.id, { status: "building", secondsAgo: 5 });
    const oldQueued = await seedBuild(testDb.client, app.id, { secondsAgo: 600 });
    const lostDeploy = await seedBuild(testDb.client, app.id, {
      status: "pushing",
      secondsAgo: 0,
    });
    await startDeploy(db(), lostDeploy, digestRef(app.id));
    // Make the deploying build stale too.
    await testDb.client.pool.query(
      "update builds set heartbeat_at = now() - interval '2 minutes' where id = $1",
      [lostDeploy.id],
    );

    const reaped = await reapLostBuilds(db(), 60);

    expect(reaped).toEqual(
      expect.arrayContaining([
        { id: lost.id, stage: "building" },
        { id: lostDeploy.id, stage: "deploying" },
      ]),
    );
    expect(reaped).toHaveLength(2);
    expect(await getBuild(testDb.client, lost.id)).toMatchObject({
      status: "failed",
      failedStage: "building",
      errorMessage: WORKER_LOST_MESSAGE,
    });
    expect((await getBuild(testDb.client, alive.id)).status).toBe("building");
    expect((await getBuild(testDb.client, oldQueued.id)).status).toBe("queued");
    expect(await deploymentsOf(testDb.client, app.id)).toEqual([
      expect.objectContaining({ status: "failed", errorMessage: WORKER_LOST_MESSAGE }),
    ]);
  });

  it("lists queued builds older than the threshold, oldest first", async () => {
    const { app } = await seedApp(testDb.client);
    const older = await seedBuild(testDb.client, app.id, { secondsAgo: 120 });
    const old = await seedBuild(testDb.client, app.id, { secondsAgo: 45 });
    await seedBuild(testDb.client, app.id, { secondsAgo: 5 });
    await seedBuild(testDb.client, app.id, { status: "cancelled", secondsAgo: 300 });

    expect(await staleQueuedBuilds(db(), 30)).toEqual([older.id, old.id]);
  });
});
