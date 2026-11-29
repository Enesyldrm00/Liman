import { PIPELINE_QUEUE, type JobName, type PipelineJob, type BuildJob } from "@liman/shared";
import { Worker, type ConnectionOptions, type Job } from "bullmq";
import type { Logger } from "pino";
import { runBuild, type BuildOutcome, type PipelineDeps } from "../pipeline/run-build.js";

/** ROADMAP section 9: on SIGTERM running jobs get this long before they are failed. */
export const SHUTDOWN_GRACE_MS = 30_000;

/** Jobs other than `build` get a worker in 1.5; until then they fail and can be retried. */
export const NOT_YET_MESSAGE = (name: string) =>
  `"${name}" jobs are not handled yet; they arrive in ROADMAP 1.5`;

export interface PipelineWorker {
  /**
   * Graceful shutdown: takes no new jobs, waits up to `graceMs` for running ones, then
   * aborts them (they fail with "worker shutdown") and waits for that to be recorded.
   */
  close(graceMs?: number): Promise<void>;
}

export interface PipelineWorkerOptions {
  connection: ConnectionOptions;
  concurrency: number;
  pipeline: PipelineDeps;
  logger: Logger;
}

/** The BullMQ consumer of `liman-pipeline` (ROADMAP section 9). */
export function startPipelineWorker(options: PipelineWorkerOptions): PipelineWorker {
  const { logger } = options;
  // Aborted when the shutdown grace period runs out; every running build listens to it.
  const shutdown = new AbortController();

  const processJob = async (job: Job<PipelineJob, BuildOutcome, JobName>) => {
    if (job.name === "build") {
      const { buildId } = job.data as BuildJob;
      return runBuild(options.pipeline, buildId, shutdown.signal);
    }
    throw new Error(NOT_YET_MESSAGE(job.name));
  };

  const worker = new Worker<PipelineJob, BuildOutcome, JobName>(PIPELINE_QUEUE, processJob, {
    connection: options.connection,
    concurrency: options.concurrency,
  });
  worker.on("failed", (job, error) => {
    logger.error(
      { jobId: job?.id, jobName: job?.name, errorMessage: error.message },
      "pipeline job failed",
    );
  });
  worker.on("error", (error) => {
    logger.error({ errorMessage: error.message }, "pipeline worker error");
  });

  return {
    async close(graceMs = SHUTDOWN_GRACE_MS) {
      // close() stops taking jobs and resolves once the running ones have finished.
      const closing = worker.close();
      const timer = setTimeout(() => {
        logger.warn({ graceMs }, "shutdown grace period over, failing running builds");
        shutdown.abort();
      }, graceMs);
      try {
        await closing;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
