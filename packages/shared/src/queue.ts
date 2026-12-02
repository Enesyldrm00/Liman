// The one BullMQ queue (ROADMAP section 9). The API adds jobs, the worker processes them.
// Job IDs are the ID of the row the job is about, so adding the same job twice is a no-op.

export const PIPELINE_QUEUE = "liman-pipeline";

/**
 * ROADMAP section 9: one attempt, and the last 1000 completed jobs are kept. Used by the
 * API, which adds jobs, and the worker's reconciler, which adds them again.
 */
export const PIPELINE_JOB_OPTIONS = {
  // A failed job is not retried by itself; the user (or a repeated DELETE) triggers it.
  attempts: 1,
  removeOnComplete: 1000,
  // Failed jobs are kept for inspection, but not forever. A lost job is harmless: the API's
  // DELETE and the worker's reconciler add a missing job again (same ID).
  removeOnFail: 1000,
} as const;

export const JOB_NAMES = ["build", "deploy", "cleanup-app"] as const;
export type JobName = (typeof JOB_NAMES)[number];

/** `cleanup-app`: remove an app marked `deleting` (containers, routes, rows). */
export interface CleanupAppJob {
  appId: string;
}

/** `build`: run the pipeline for a `queued` build. */
export interface BuildJob {
  buildId: string;
}

/** `deploy`: carry out a `pending` rollback or redeploy (no build; ROADMAP 1.5). */
export interface DeployJob {
  deploymentId: string;
}

export type PipelineJob = CleanupAppJob | BuildJob | DeployJob;

/**
 * Redis key the API sets to ask the worker to stop an active build (ROADMAP section 9).
 * The worker checks it between steps and once a second during long ones.
 */
export const buildCancelKey = (buildId: string) => `liman:build:${buildId}:cancel`;
export const BUILD_CANCEL_TTL_SECONDS = 3600;
