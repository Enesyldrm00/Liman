import { apps, builds, deployments, githubInstallations, type Database } from "@liman/db";
import type { WORKER_CANCELLABLE_BUILD_STATUSES } from "@liman/shared";
import { type BuildStage } from "@liman/shared";
import { and, eq, inArray, lt, sql } from "drizzle-orm";

// Build transitions the worker owns (ROADMAP section 8, ADR-0004). Each one is a single
// conditional UPDATE: the status changes only if it is still the expected one. Zero rows
// means another party (the API, the reaper, another worker) changed it first, and the
// caller stops touching this build.

/** Longer error messages are cut so a row stays small; the full output is in the build log. */
export const ERROR_MESSAGE_MAX_LENGTH = 2000;

/** Stages a running build can be in; `queued` is not a stage, it has not started yet. */
export type ActiveStage = BuildStage;

/** What the pipeline needs to know about a claimed build. */
export interface ClaimedBuild {
  readonly id: string;
  readonly appId: string;
  readonly commitSha: string;
  readonly app: {
    readonly status: "active" | "deleting";
    readonly repoId: number;
    readonly port: number;
    readonly healthPath: string;
  };
  readonly installation: {
    /** GitHub's installation ID, used to mint tokens. */
    readonly githubId: number;
    readonly suspended: boolean;
  };
}

const cut = (message: string) =>
  message.length > ERROR_MESSAGE_MAX_LENGTH
    ? `${message.slice(0, ERROR_MESSAGE_MAX_LENGTH - 1)}…`
    : message;

/**
 * `queued → cloning`. Sets `started_at` and `heartbeat_at` in the same statement, so the
 * reaper sees the build from its first second (Phase 0 note). Returns null when the build
 * is no longer queued (cancelled by a newer push, or claimed by another worker after
 * BullMQ handed the job out twice): the job is then skipped (scenarios 1, 5, 6).
 */
export async function claimBuild(db: Database, buildId: string): Promise<ClaimedBuild | null> {
  const claimed = await db
    .update(builds)
    .set({ status: "cloning", startedAt: sql`now()`, heartbeatAt: sql`now()` })
    .where(and(eq(builds.id, buildId), eq(builds.status, "queued")))
    .returning({ id: builds.id });
  if (claimed.length === 0) {
    return null;
  }
  const [row] = await db
    .select({
      id: builds.id,
      appId: builds.appId,
      commitSha: builds.commitSha,
      appStatus: apps.status,
      repoId: apps.repoId,
      port: apps.port,
      healthPath: apps.healthPath,
      installationId: githubInstallations.installationId,
      suspendedAt: githubInstallations.suspendedAt,
    })
    .from(builds)
    .innerJoin(apps, eq(apps.id, builds.appId))
    .innerJoin(githubInstallations, eq(githubInstallations.id, apps.installationRef))
    .where(eq(builds.id, buildId));
  if (!row) {
    // The app was deleted (cascade) between the two statements; nothing left to build.
    return null;
  }
  return {
    id: row.id,
    appId: row.appId,
    commitSha: row.commitSha,
    app: {
      status: row.appStatus,
      repoId: row.repoId,
      port: row.port,
      healthPath: row.healthPath,
    },
    installation: { githubId: row.installationId, suspended: row.suspendedAt !== null },
  };
}

/** `cloning → building` and `building → pushing`; `pushing → deploying` is {@link startDeploy}. */
export async function advanceBuild(
  db: Database,
  buildId: string,
  from: "cloning" | "building",
  to: "building" | "pushing",
): Promise<boolean> {
  const rows = await db
    .update(builds)
    .set({ status: to, heartbeatAt: sql`now()` })
    .where(and(eq(builds.id, buildId), eq(builds.status, from)))
    .returning({ id: builds.id });
  return rows.length === 1;
}

/** Keeps the reaper away while the build is in `stage`. False once the build left it. */
export async function heartbeat(db: Database, buildId: string): Promise<boolean> {
  const rows = await db
    .update(builds)
    .set({ heartbeatAt: sql`now()` })
    .where(
      and(
        eq(builds.id, buildId),
        inArray(builds.status, ["cloning", "building", "pushing", "deploying"]),
      ),
    )
    .returning({ id: builds.id });
  return rows.length === 1;
}

/**
 * `stage → failed`, recording which stage failed and why. During `deploying` the pending
 * deployment fails in the same transaction, so no `pending` row is left behind.
 */
export async function failBuild(
  db: Database,
  buildId: string,
  stage: ActiveStage,
  message: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(builds)
      .set({
        status: "failed",
        failedStage: stage,
        errorMessage: cut(message),
        finishedAt: sql`now()`,
      })
      .where(and(eq(builds.id, buildId), eq(builds.status, stage)))
      .returning({ id: builds.id });
    if (rows.length === 0) {
      return false;
    }
    if (stage === "deploying") {
      await tx
        .update(deployments)
        .set({ status: "failed", errorMessage: cut(message), finishedAt: sql`now()` })
        .where(and(eq(deployments.buildId, buildId), eq(deployments.status, "pending")));
    }
    return true;
  });
}

/**
 * `stage → cancelled` after the cancel flag was seen. Only `cloning`, `building` and
 * `pushing` can be cancelled; a build in `deploying` always finishes (ROADMAP section 8).
 */
export async function cancelBuild(
  db: Database,
  buildId: string,
  stage: (typeof WORKER_CANCELLABLE_BUILD_STATUSES)[number],
  message: string,
): Promise<boolean> {
  const rows = await db
    .update(builds)
    .set({ status: "cancelled", errorMessage: cut(message), finishedAt: sql`now()` })
    .where(and(eq(builds.id, buildId), eq(builds.status, stage)))
    .returning({ id: builds.id });
  return rows.length === 1;
}

/**
 * `pushing → deploying` with the pushed image, and a `pending` deployment for it, in one
 * transaction. Returns the deployment ID, or null when the build was no longer `pushing`.
 */
export async function startDeploy(
  db: Database,
  build: Pick<ClaimedBuild, "id" | "appId">,
  imageRef: string,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    const moved = await tx
      .update(builds)
      .set({ status: "deploying", imageRef, heartbeatAt: sql`now()` })
      .where(and(eq(builds.id, build.id), eq(builds.status, "pushing")))
      .returning({ id: builds.id });
    if (moved.length === 0) {
      return null;
    }
    const [deployment] = await tx
      .insert(deployments)
      .values({ appId: build.appId, buildId: build.id, kind: "build", imageRef })
      .returning({ id: deployments.id });
    if (!deployment) {
      throw new Error("deployment insert returned no row");
    }
    return deployment.id;
  });
}

/**
 * `deploying → succeeded`, the new deployment `active` and the previous one `superseded`,
 * in one transaction (ROADMAP section 8). The partial unique index allows only one active
 * deployment per app, so the old one is superseded first. Returns false, and changes
 * nothing, when the build was no longer `deploying`.
 */
export async function finishDeploy(
  db: Database,
  build: Pick<ClaimedBuild, "id" | "appId">,
  deploymentId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(builds)
      .set({ status: "succeeded", finishedAt: sql`now()` })
      .where(and(eq(builds.id, build.id), eq(builds.status, "deploying")))
      .returning({ id: builds.id });
    if (rows.length === 0) {
      return false;
    }
    await tx
      .update(deployments)
      .set({ status: "superseded" })
      .where(and(eq(deployments.appId, build.appId), eq(deployments.status, "active")));
    const activated = await tx
      .update(deployments)
      .set({ status: "active", finishedAt: sql`now()` })
      .where(and(eq(deployments.id, deploymentId), eq(deployments.status, "pending")))
      .returning({ id: deployments.id });
    if (activated.length === 0) {
      throw new Error("pending deployment not found");
    }
    return true;
  });
}

/** Message the reaper writes on builds whose worker stopped sending heartbeats. */
export const WORKER_LOST_MESSAGE = "worker lost";

/**
 * Reaper (ROADMAP section 9, scenario 6): builds in a running stage whose heartbeat is older
 * than `staleSeconds` fail with "worker lost", `failed_stage` = the stage they were in
 * (the right-hand side of SET sees the old row). Their pending deployments fail too.
 */
export async function reapLostBuilds(
  db: Database,
  staleSeconds: number,
): Promise<{ id: string; stage: ActiveStage }[]> {
  return db.transaction(async (tx) => {
    const reaped = await tx
      .update(builds)
      .set({
        status: "failed",
        failedStage: sql`${builds.status}`,
        errorMessage: WORKER_LOST_MESSAGE,
        finishedAt: sql`now()`,
      })
      .where(
        and(
          inArray(builds.status, ["cloning", "building", "pushing", "deploying"]),
          lt(
            sql`coalesce(${builds.heartbeatAt}, ${builds.startedAt}, ${builds.queuedAt})`,
            sql`now() - make_interval(secs => ${staleSeconds})`,
          ),
        ),
      )
      .returning({ id: builds.id, stage: builds.failedStage });
    if (reaped.length > 0) {
      await tx
        .update(deployments)
        .set({ status: "failed", errorMessage: WORKER_LOST_MESSAGE, finishedAt: sql`now()` })
        .where(
          and(
            inArray(
              deployments.buildId,
              reaped.map((row) => row.id),
            ),
            eq(deployments.status, "pending"),
          ),
        );
    }
    return reaped.map((row) => ({ id: row.id, stage: row.stage ?? "cloning" }));
  });
}

/**
 * Reconciler (ROADMAP section 9, scenario 8): `queued` builds older than `olderThanSeconds`.
 * Their jobs may never have reached Redis (the API stopped between commit and enqueue, or
 * Redis was down), so the caller adds them again; the job ID is the build ID.
 */
export async function staleQueuedBuilds(db: Database, olderThanSeconds: number): Promise<string[]> {
  const rows = await db
    .select({ id: builds.id })
    .from(builds)
    .where(
      and(
        eq(builds.status, "queued"),
        lt(builds.queuedAt, sql`now() - make_interval(secs => ${olderThanSeconds})`),
      ),
    )
    .orderBy(builds.queuedAt)
    .limit(500);
  return rows.map((row) => row.id);
}
