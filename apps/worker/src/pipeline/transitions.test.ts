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
  isDeployStale,
  reapLostBuilds,
  skipBuildDeploy,
  staleQueuedBuilds,
  startDeploy,
  type StartDeployResult,
} from "./transitions.js";

let testDb: TestDb;
const db = () => testDb.client.db;

/** The deployment ID of a started deploy; fails the test otherwise. */
function started(result: StartDeployResult): string {
  if (result.kind !== "started") throw new Error(`deploy not started: ${result.kind}`);
  return result.deploymentId;
}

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
      const deploymentId = started(await startDeploy(db(), build, digestRef(app.id, hex)));
      expect(await getBuild(testDb.client, build.id)).toMatchObject({
        status: "deploying",
        imageRef: digestRef(app.id, hex),
      });
      expect(await finishDeploy(db(), build, deploymentId)).toBe(true);
      expect((await getBuild(testDb.client, build.id)).status).toBe("succeeded");
      ids.push(deploymentId);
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
    expect(await startDeploy(db(), build, digestRef(app.id))).toEqual({ kind: "lost" });
    expect(await deploymentsOf(testDb.client, app.id)).toHaveLength(0);

    const deploying = await seedBuild(testDb.client, app.id, { status: "pushing" });
    const deploymentId = started(await startDeploy(db(), deploying, digestRef(app.id)));
    await failBuild(db(), deploying.id, "deploying", "health check failed");
    expect(await finishDeploy(db(), deploying, deploymentId)).toBe(false);
    // The pending deployment failed together with its build.
    expect(await deploymentsOf(testDb.client, app.id)).toEqual([
      expect.objectContaining({ status: "failed", errorMessage: "health check failed" }),
    ]);
  });
});

describe("deploy guards (1.5)", () => {
  it("does not start the deploy of an app being deleted", async () => {
    const { app } = await seedApp(testDb.client, { status: "deleting" });
    const build = await seedBuild(testDb.client, app.id, { status: "pushing" });
    expect(await startDeploy(db(), build, digestRef(app.id))).toEqual({ kind: "app_deleting" });
    expect((await getBuild(testDb.client, build.id)).status).toBe("pushing");
    expect(await deploymentsOf(testDb.client, app.id)).toHaveLength(0);
  });

  it("skipBuildDeploy cancels the build and fails its pending deployment together", async () => {
    const { app } = await seedApp(testDb.client);
    const build = await seedBuild(testDb.client, app.id, { status: "pushing" });
    started(await startDeploy(db(), build, digestRef(app.id)));
    expect(await skipBuildDeploy(db(), build.id, "newer is live")).toBe(true);
    expect(await getBuild(testDb.client, build.id)).toMatchObject({
      status: "cancelled",
      errorMessage: "newer is live",
    });
    expect(await deploymentsOf(testDb.client, app.id)).toEqual([
      expect.objectContaining({ status: "failed", errorMessage: "newer is live" }),
    ]);
    // A second call finds the build no longer deploying.
    expect(await skipBuildDeploy(db(), build.id, "again")).toBe(false);
  });
});

describe("staleness check (scenario 4)", () => {
  /** A build queued `secondsAgo`, pushed and with a pending deployment. */
  async function pending(appId: string, secondsAgo: number) {
    const build = await seedBuild(testDb.client, appId, { status: "pushing", secondsAgo });
    return { build, deploymentId: started(await startDeploy(db(), build, digestRef(appId))) };
  }

  /** A pending rollback/redeploy of `buildId`, asked for `secondsAgo`. */
  async function request(
    appId: string,
    buildId: string,
    kind: "rollback" | "redeploy",
    secondsAgo: number,
  ) {
    const result = await testDb.client.pool.query<{ id: string }>(
      `insert into deployments (app_id, build_id, kind, image_ref, created_at)
       values ($1, $2, $3, $4, now() - make_interval(secs => $5)) returning id`,
      [appId, buildId, kind, digestRef(appId), secondsAgo],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("no deployment");
    return id;
  }

  it("is not stale with nothing live, or with an older build live", async () => {
    const { app } = await seedApp(testDb.client);
    const older = await pending(app.id, 60);
    const newer = await pending(app.id, 30);
    expect(await isDeployStale(db(), older.deploymentId)).toBe(false);
    expect(await finishDeploy(db(), older.build, older.deploymentId)).toBe(true);
    expect(await isDeployStale(db(), newer.deploymentId)).toBe(false);
  });

  it("is stale when a build queued later is already live", async () => {
    const { app } = await seedApp(testDb.client);
    const a = await pending(app.id, 60);
    const b = await pending(app.id, 30);
    expect(await finishDeploy(db(), b.build, b.deploymentId)).toBe(true);
    expect(await isDeployStale(db(), a.deploymentId)).toBe(true);
  });

  it("does not let a build queued before a rollback replace it, but one queued after does", async () => {
    const { app } = await seedApp(testDb.client);
    const old = await pending(app.id, 300);
    expect(await finishDeploy(db(), old.build, old.deploymentId)).toBe(true);
    const before = await pending(app.id, 120);
    const rollback = await request(app.id, old.build.id, "rollback", 60);
    const after = await pending(app.id, 10);
    await testDb.client.pool.query("update deployments set status = 'superseded' where id = $1", [
      old.deploymentId,
    ]);
    await testDb.client.pool.query("update deployments set status = 'active' where id = $1", [
      rollback,
    ]);
    expect(await isDeployStale(db(), before.deploymentId)).toBe(true);
    expect(await isDeployStale(db(), after.deploymentId)).toBe(false);
  });

  it("goes ahead with a rollback asked for after the live build was queued", async () => {
    const { app } = await seedApp(testDb.client);
    const old = await pending(app.id, 300);
    expect(await finishDeploy(db(), old.build, old.deploymentId)).toBe(true);
    const live = await pending(app.id, 120);
    expect(await finishDeploy(db(), live.build, live.deploymentId)).toBe(true);
    const rollback = await request(app.id, old.build.id, "rollback", 10);
    expect(await isDeployStale(db(), rollback)).toBe(false);
  });

  it("drops a redeploy once a different build went live", async () => {
    const { app } = await seedApp(testDb.client);
    const a = await pending(app.id, 300);
    expect(await finishDeploy(db(), a.build, a.deploymentId)).toBe(true);
    const redeploy = await request(app.id, a.build.id, "redeploy", 10);
    expect(await isDeployStale(db(), redeploy)).toBe(false);
    // A build queued earlier goes live before the redeploy got the lock.
    const b = await pending(app.id, 120);
    expect(await finishDeploy(db(), b.build, b.deploymentId)).toBe(true);
    expect(await isDeployStale(db(), redeploy)).toBe(true);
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
