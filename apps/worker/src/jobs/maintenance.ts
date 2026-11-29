import type { Database } from "@liman/db";
import type { JobName, PipelineJob } from "@liman/shared";
import type { Queue } from "bullmq";
import type { Logger } from "pino";
import type { Builder } from "../builders/builder.js";
import { reapLostBuilds, staleQueuedBuilds } from "../pipeline/transitions.js";

/** ROADMAP section 9: a running build without a heartbeat for this long has lost its worker. */
export const REAP_AFTER_SECONDS = 60;
/** ROADMAP section 9: a build still `queued` after this long may have no job in Redis. */
export const RECONCILE_AFTER_SECONDS = 30;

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
      if (await requeue(queue, buildId)) requeued += 1;
    } catch (error) {
      logger?.warn({ buildId, errorMessage: (error as Error).message }, "could not re-add job");
    }
  }
  return requeued;
}

/** Makes sure `buildId` has a job that will run. True when a job was (re-)added. */
async function requeue(queue: PipelineQueue, buildId: string): Promise<boolean> {
  const job = await queue.getJob(buildId);
  if (job) {
    const state = await job.getState();
    if (state === "failed") {
      await job.retry();
      return true;
    }
    if (
      state === "waiting" ||
      state === "delayed" ||
      state === "active" ||
      state === "prioritized" ||
      state === "waiting-children"
    ) {
      return false; // the job is on its way
    }
    // completed, or unknown (half-removed): replace it, or the build waits forever.
    await job.remove();
  }
  await queue.add("build", { buildId }, { jobId: buildId });
  return true;
}

/** One maintenance round: the reaper, then the reconciler. Errors are logged, not thrown. */
export async function runMaintenance(deps: {
  db: Database;
  queue: PipelineQueue;
  logger: Logger;
}): Promise<void> {
  try {
    const reaped = await reapLostBuilds(deps.db, REAP_AFTER_SECONDS);
    for (const build of reaped) {
      deps.logger.warn({ buildId: build.id, stage: build.stage }, "build reaped: worker lost");
    }
  } catch (error) {
    deps.logger.error({ errorMessage: (error as Error).message }, "reaper failed");
  }
  try {
    const requeued = await reconcileQueuedBuilds(deps.db, deps.queue, deps.logger);
    if (requeued > 0) {
      deps.logger.warn({ requeued }, "re-added jobs for builds left in queued");
    }
  } catch (error) {
    deps.logger.error({ errorMessage: (error as Error).message }, "reconciler failed");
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
