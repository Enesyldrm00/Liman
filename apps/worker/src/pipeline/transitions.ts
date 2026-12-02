import { apps, builds, deployments, githubInstallations, type Database } from "@liman/db";
import type { BuildStage, WORKER_CANCELLABLE_BUILD_STATUSES } from "@liman/shared";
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

export type StartDeployResult =
  | { readonly kind: "started"; readonly deploymentId: string }
  /** The app is being deleted; the build was not moved (the caller cancels it). */
  | { readonly kind: "app_deleting" }
  /** The build was no longer `pushing`; someone else owns it. */
  | { readonly kind: "lost" };

/**
 * `pushing → deploying` with the pushed image, and a `pending` deployment for it, in one
 * transaction. Only while the app is `active`: the build of an app being deleted must not
 * start a container (1.3 debt). The app can still be marked `deleting` right after this;
 * the deploy checks again once it holds the app's deploy lock, which the cleanup job takes
 * too, so a deploy and a cleanup of the same app never overlap.
 */
export async function startDeploy(
  db: Database,
  build: Pick<ClaimedBuild, "id" | "appId">,
  imageRef: string,
): Promise<StartDeployResult> {
  return db.transaction(async (tx) => {
    const [app] = await tx
      .select({ status: apps.status })
      .from(apps)
      .where(eq(apps.id, build.appId));
    if (app?.status !== "active") {
      return { kind: "app_deleting" };
    }
    const moved = await tx
      .update(builds)
      .set({ status: "deploying", imageRef, heartbeatAt: sql`now()` })
      .where(and(eq(builds.id, build.id), eq(builds.status, "pushing")))
      .returning({ id: builds.id });
    if (moved.length === 0) {
      return { kind: "lost" };
    }
    const [deployment] = await tx
      .insert(deployments)
      .values({ appId: build.appId, buildId: build.id, kind: "build", imageRef })
      .returning({ id: deployments.id });
    if (!deployment) {
      throw new Error("deployment insert returned no row");
    }
    return { kind: "started", deploymentId: deployment.id };
  });
}

/**
 * `deploying → cancelled` for a deploy that was not carried out: a newer version is live
 * (scenario 4) or the app is being deleted. Its pending deployment fails with the same
 * message, in the same transaction. False when the build was no longer `deploying`.
 */
export async function skipBuildDeploy(
  db: Database,
  buildId: string,
  message: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .update(builds)
      .set({ status: "cancelled", errorMessage: cut(message), finishedAt: sql`now()` })
      .where(and(eq(builds.id, buildId), eq(builds.status, "deploying")))
      .returning({ id: builds.id });
    if (rows.length === 0) {
      return false;
    }
    await tx
      .update(deployments)
      .set({ status: "failed", errorMessage: cut(message), finishedAt: sql`now()` })
      .where(and(eq(deployments.buildId, buildId), eq(deployments.status, "pending")));
    return true;
  });
}

/**
 * Staleness check (ROADMAP section 8, scenario 4), run while holding the app's deploy lock.
 * Every deployment has an "intent time": for a build, when the build was queued (the push
 * it came from); for a rollback or redeploy, when the user asked for it. A pending
 * deployment is stale when the active one has a later intent time: a newer push, or a
 * rollback the user asked for after this build was queued, is already live and must not be
 * replaced by an older intent. A redeploy is also stale once a different build is live:
 * it was meant to restart the version that was live when the user asked.
 */
export async function isDeployStale(db: Database, deploymentId: string): Promise<boolean> {
  const result = await db.execute<{ stale: boolean }>(sql`
    select exists (
      select 1
      from deployments t
      join builds tb on tb.id = t.build_id
      join deployments a on a.app_id = t.app_id and a.status = 'active'
      join builds ab on ab.id = a.build_id
      where t.id = ${deploymentId}
        and (
          (case when a.kind = 'build' then ab.queued_at else a.created_at end)
            > (case when t.kind = 'build' then tb.queued_at else t.created_at end)
          or (t.kind = 'redeploy' and a.build_id <> t.build_id)
        )
    ) as stale
  `);
  return result.rows[0]?.stale === true;
}

/** What a deploy needs to know about the app, read while holding its deploy lock. */
export interface DeployApp {
  readonly status: "active" | "deleting";
  readonly subdomain: string;
  readonly port: number;
  readonly healthPath: string;
}

/**
 * The app as it is now. Port and health path can change (PATCH) while a build runs; the
 * deploy uses the current values. Null when the app row is gone.
 */
export async function readDeployApp(db: Database, appId: string): Promise<DeployApp | null> {
  const [row] = await db
    .select({
      status: apps.status,
      subdomain: apps.subdomain,
      port: apps.port,
      healthPath: apps.healthPath,
    })
    .from(apps)
    .where(eq(apps.id, appId));
  return row ?? null;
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

/** A `pending` rollback or redeploy, as the deploy job needs it. */
export interface RequestedDeployment {
  readonly id: string;
  readonly appId: string;
  readonly buildId: string;
  readonly kind: "rollback" | "redeploy";
  readonly imageRef: string;
}

/**
 * The rollback or redeploy `deploymentId`, if it is still `pending`. Null otherwise: done,
 * failed by the reaper, or gone with its app. A job for it then does nothing.
 */
export async function pendingRequestedDeployment(
  db: Database,
  deploymentId: string,
): Promise<RequestedDeployment | null> {
  const [row] = await db
    .select({
      id: deployments.id,
      appId: deployments.appId,
      buildId: deployments.buildId,
      kind: deployments.kind,
      imageRef: deployments.imageRef,
    })
    .from(deployments)
    .where(
      and(
        eq(deployments.id, deploymentId),
        eq(deployments.status, "pending"),
        inArray(deployments.kind, ["rollback", "redeploy"]),
      ),
    );
  if (!row || row.kind === "build") return null;
  return { ...row, kind: row.kind };
}

/**
 * A rollback or redeploy `pending → active`, the previous active one `superseded`, in one
 * transaction (ROADMAP section 8). False, changing nothing, when it is no longer pending.
 */
export async function finishRequestedDeployment(
  db: Database,
  appId: string,
  deploymentId: string,
): Promise<boolean> {
  try {
    await db.transaction(async (tx) => {
      // Superseded first: the partial unique index allows one active deployment per app.
      await tx
        .update(deployments)
        .set({ status: "superseded" })
        .where(and(eq(deployments.appId, appId), eq(deployments.status, "active")));
      // The gate, as in every other transition (ADR-0004): one conditional UPDATE. No row
      // means it is no longer pending, and throwing rolls the supersede back too.
      const rows = await tx
        .update(deployments)
        .set({ status: "active", finishedAt: sql`now()` })
        .where(and(eq(deployments.id, deploymentId), eq(deployments.status, "pending")))
        .returning({ id: deployments.id });
      if (rows.length !== 1) throw new NotPendingError();
    });
    return true;
  } catch (error) {
    if (error instanceof NotPendingError) return false;
    throw error;
  }
}

/** Rolls back {@link finishRequestedDeployment}'s transaction when the row moved on. */
class NotPendingError extends Error {}

/** A rollback or redeploy `pending → failed`. False when it was no longer pending. */
export async function failRequestedDeployment(
  db: Database,
  deploymentId: string,
  message: string,
): Promise<boolean> {
  const rows = await db
    .update(deployments)
    .set({ status: "failed", errorMessage: cut(message), finishedAt: sql`now()` })
    .where(and(eq(deployments.id, deploymentId), eq(deployments.status, "pending")))
    .returning({ id: deployments.id });
  return rows.length === 1;
}

/**
 * Rollbacks and redeploys still `pending` after `olderThanSeconds`, oldest first, with their
 * age. The reconciler re-adds their jobs; past the give-up age the reaper fails them.
 */
export async function stalePendingRequests(
  db: Database,
  olderThanSeconds: number,
): Promise<{ id: string; appId: string; ageSeconds: number }[]> {
  const rows = await db
    .select({
      id: deployments.id,
      appId: deployments.appId,
      ageSeconds: sql<number>`extract(epoch from now() - ${deployments.createdAt})::float8`,
    })
    .from(deployments)
    .where(
      and(
        eq(deployments.status, "pending"),
        inArray(deployments.kind, ["rollback", "redeploy"]),
        lt(deployments.createdAt, sql`now() - make_interval(secs => ${olderThanSeconds})`),
      ),
    )
    .orderBy(deployments.createdAt)
    .limit(500);
  return rows;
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
