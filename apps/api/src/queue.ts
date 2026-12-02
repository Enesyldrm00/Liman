import {
  PIPELINE_JOB_OPTIONS,
  PIPELINE_QUEUE,
  type JobName,
  type PipelineJob,
} from "@liman/shared";
import { Queue } from "bullmq";

/**
 * What the API puts on the pipeline queue: `cleanup-app` (1.1), `build` (1.2) and `deploy`
 * (rollback and redeploy, 1.5).
 */
export interface PipelineQueue {
  /**
   * Adds a `build` job per build, job ID = build ID, so adding one twice is a no-op. Called
   * after the builds are committed; if it fails, the reconciler in the worker re-adds `queued`
   * builds older than 30 seconds (ROADMAP section 8, scenario 8).
   */
  addBuilds(buildIds: readonly string[]): Promise<void>;
  /**
   * Adds the `deploy` job of a pending rollback or redeploy; job ID = deployment ID. If it
   * fails, the worker's reconciler re-adds it after 30 seconds.
   */
  addDeployment(deploymentId: string): Promise<void>;
  /**
   * Makes sure a `cleanup-app` job exists for the app. Safe to call again: the job ID is
   * the app ID, so a waiting job is not duplicated, and a job that failed is retried.
   */
  ensureCleanupApp(appId: string): Promise<void>;
  close(): Promise<void>;
}

/** Tries once and fails fast, like the API's other Redis client (see redis.ts). */
export function createPipelineQueue(redisUrl: string): PipelineQueue {
  const queue = new Queue<PipelineJob, void, JobName>(PIPELINE_QUEUE, {
    connection: { url: redisUrl, maxRetriesPerRequest: 1, commandTimeout: 2_000 },
    skipWaitingForReady: true,
    defaultJobOptions: PIPELINE_JOB_OPTIONS,
  });
  return pipelineQueueFrom(queue);
}

/** Wraps an existing queue; tests use it with a queue on a test container. */
export function pipelineQueueFrom(queue: Queue<PipelineJob, void, JobName>): PipelineQueue {
  return {
    async addBuilds(buildIds) {
      if (buildIds.length === 0) {
        return;
      }
      await queue.addBulk(
        buildIds.map((buildId) => ({
          name: "build" as const,
          data: { buildId },
          opts: { jobId: buildId },
        })),
      );
    },

    async addDeployment(deploymentId) {
      await queue.add("deploy", { deploymentId }, { jobId: deploymentId });
    },

    async ensureCleanupApp(appId) {
      const existing = await queue.getJob(appId);
      if (existing && (await existing.isFailed())) {
        try {
          await existing.retry();
          return;
        } catch (error) {
          // A concurrent DELETE retried it first, so it is no longer failed. If it is
          // queued again, the `add` below is a no-op; anything else is a real error.
          if (await existing.isFailed()) {
            throw error;
          }
        }
      }
      // A waiting, active or completed job with this ID makes `add` a no-op.
      await queue.add("cleanup-app", { appId }, { jobId: appId });
    },
    close: () => queue.close(),
  };
}
