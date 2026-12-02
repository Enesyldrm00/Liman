import { errorFields, type Database, type DbClient } from "@liman/db";
import type { JobName, PipelineJob } from "@liman/shared";
import type { Queue } from "bullmq";
import type { Logger } from "pino";
import type { Builder } from "../builders/builder.js";
import { isAppLockFree } from "../pipeline/deploy-lock.js";
import {
  WORKER_LOST_MESSAGE,
  failRequestedDeployment,
  reapLostBuilds,
  stalePendingRequests,
  staleQueuedBuilds,
} from "../pipeline/transitions.js";

/** ROADMAP section 9: a running build without a heartbeat for this long has lost its worker. */
export const REAP_AFTER_SECONDS = 60;
/** ROADMAP section 9: a build still `queued` after this long may have no job in Redis. */
export const RECONCILE_AFTER_SECONDS = 30;
/**
 * A rollback or redeploy still `pending` this long, whose job is neither waiting nor
 * running and whose app nobody is deploying, has lost its worker (1.5 kickoff decision).
 * It has no heartbeat, so the age stands in: a deploy takes at most a lock wait, the
 * health timeout and a stop of 25 seconds.
 */
export const GIVE_UP_PENDING_AFTER_SECONDS = 300;

export const MAINTENANCE_INTERVAL_MS = 60_000;
export const PRUNE_INTERVAL_MS = 60 * 60_000;

export type PipelineQueue = Queue<PipelineJob, void, JobName>;

/**
 * Reconciler (scenario 8): adds the job of every stale `queued` build again. The job ID is
 * the build ID, so a job that is still waiting or running makes this a no-op. A job that
 * already ended while its build is still `queued` (the processor failed before it could
 * claim, e.g. the database was down) is retried, or replaced if it completed.
 */
export async function reconcileQueuedBuilds(
  db: Database,
  queue: PipelineQueue,
  logger?: Logger,
): Promise<number> {
  const ids = await staleQueuedBuilds(db, RECONCILE_AFTER_SECONDS);
  let requeued = 0;
  for (const buildId of ids) {
    // One build at a time: an error here (e.g. another worker retried the same job a moment
    // earlier) must not leave the rest of the round without jobs.
    try {
      if (await requeue(queue, "build", buildId)) requeued += 1;
    } catch (error) {
      logger?.warn({ buildId, ...errorFields(error) }, "could not re-add job");
    }
  }
  return requeued;
}

/** States in which a job is on its way and must be left alone. */
const ON_ITS_WAY = new Set(["waiting", "delayed", "active", "prioritized", "waiting-children"]);

/** Makes sure job `jobId` exists and will run. True when a job was (re-)added. */
async function requeue(
  queue: PipelineQueue,
  name: "build" | "deploy",
  jobId: string,
): Promise<boolean> {
  const job = await queue.getJob(jobId);
  if (job) {
    const state = await job.getState();
    if (state === "failed") {
      await job.retry();
      return true;
    }
    if (ON_ITS_WAY.has(state)) {
      return false; // the job is on its way
    }
    // completed, or unknown (half-removed): replace it, or the row waits forever.
    await job.remove();
  }
  if (name === "build") await queue.add("build", { buildId: jobId }, { jobId });
  else await queue.add("deploy", { deploymentId: jobId }, { jobId });
  return true;
}

/**
 * Rollbacks and redeploys left `pending` (1.5): under {@link GIVE_UP_PENDING_AFTER_SECONDS}
 * their job is re-added, like a queued build's (the API stopped before adding it, or Redis
 * lost it). Past it, one whose job is not on its way and whose app lock is free fails with
 * "worker lost": no worker is deploying it.
 */
export async function reconcilePendingDeployments(deps: {
  db: Database;
  pool: DbClient["pool"];
  queue: PipelineQueue;
  logger?: Logger;
}): Promise<{ requeued: number; failed: number }> {
  let requeued = 0;
  let failed = 0;
  for (const row of await stalePendingRequests(deps.db, RECONCILE_AFTER_SECONDS)) {
    try {
      if (row.ageSeconds < GIVE_UP_PENDING_AFTER_SECONDS) {
        if (await requeue(deps.queue, "deploy", row.id)) requeued += 1;
        continue;
      }
      const job = await deps.queue.getJob(row.id);
      const state = job ? await job.getState() : "missing";
      if (ON_ITS_WAY.has(state) || !(await isAppLockFree(deps.pool, row.appId))) continue;
      if (await failRequestedDeployment(deps.db, row.id, WORKER_LOST_MESSAGE)) {
        failed += 1;
        deps.logger?.warn(
          { deploymentId: row.id, appId: row.appId },
          "deployment reaped: worker lost",
        );
      }
    } catch (error) {
      deps.logger?.warn(
        { deploymentId: row.id, ...errorFields(error) },
        "could not reconcile deployment",
      );
    }
  }
  return { requeued, failed };
}

/**
 * One maintenance round: the reaper, the reconciler, then pending rollbacks and redeploys.
 * Errors are logged, not thrown.
 */
export async function runMaintenance(deps: {
  db: Database;
  pool: DbClient["pool"];
  queue: PipelineQueue;
  logger: Logger;
}): Promise<void> {
  try {
    const reaped = await reapLostBuilds(deps.db, REAP_AFTER_SECONDS);
    for (const build of reaped) {
      deps.logger.warn({ buildId: build.id, stage: build.stage }, "build reaped: worker lost");
    }
  } catch (error) {
    deps.logger.error(errorFields(error), "reaper failed");
  }
  try {
    const requeued = await reconcileQueuedBuilds(deps.db, deps.queue, deps.logger);
    if (requeued > 0) {
      deps.logger.warn({ requeued }, "re-added jobs for builds left in queued");
    }
  } catch (error) {
    deps.logger.error(errorFields(error), "reconciler failed");
  }
  try {
    const { requeued } = await reconcilePendingDeployments(deps);
    if (requeued > 0) {
      deps.logger.warn({ requeued }, "re-added jobs for rollbacks and redeploys left pending");
    }
  } catch (error) {
    deps.logger.error(errorFields(error), "deployment reconciler failed");
  }
}

/**
 * Runs maintenance at startup and every minute, and prunes the builder's leftovers (Docker
 * build cache, unused images) at startup and every hour, so they do not fill the disk
 * (ROADMAP 1.3, section 13). Every worker runs these; the conditional updates make that
 * safe. A prune runs on its own: it can take minutes and must not hold up the reaper and
 * the reconciler. A round is skipped while the previous one of its kind is still going.
 * Returns a stop function: it aborts a running prune and waits for both to settle.
 */
export function startMaintenance(deps: {
  db: Database;
  pool: DbClient["pool"];
  queue: PipelineQueue;
  builder: Builder;
  logger: Logger;
  intervalMs?: number;
  pruneIntervalMs?: number;
}): () => Promise<void> {
  const stopping = new AbortController();
  let maintenance: Promise<void> | null = null;
  let pruning: Promise<void> | null = null;

  const round = () => {
    if (stopping.signal.aborted || maintenance) return;
    maintenance = runMaintenance(deps).finally(() => {
      maintenance = null;
    });
  };
  const prune = () => {
    if (stopping.signal.aborted || pruning) return;
    pruning = deps.builder
      .prune(stopping.signal)
      .then(() => {
        deps.logger.info("pruned build cache and unused images");
      })
      .catch((error: unknown) => {
        if (stopping.signal.aborted) return;
        deps.logger.error({ errorMessage: (error as Error).message }, "prune failed");
      })
      .finally(() => {
        pruning = null;
      });
  };
  round();
  prune();
  const maintenanceTimer = setInterval(round, deps.intervalMs ?? MAINTENANCE_INTERVAL_MS);
  const pruneTimer = setInterval(prune, deps.pruneIntervalMs ?? PRUNE_INTERVAL_MS);
  return async () => {
    stopping.abort();
    clearInterval(maintenanceTimer);
    clearInterval(pruneTimer);
    await Promise.all([maintenance, pruning]);
  };
}
