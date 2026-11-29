// The one BullMQ queue (ROADMAP section 9). The API adds jobs, the worker processes them.
// Job IDs are the ID of the row the job is about, so adding the same job twice is a no-op.

export const PIPELINE_QUEUE = "liman-pipeline";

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

export type PipelineJob = CleanupAppJob | BuildJob;

/**
 * Redis key the API sets to ask the worker to stop an active build (ROADMAP section 9).
 * The worker checks it between steps and once a second during long ones.
 */
export const buildCancelKey = (buildId: string) => `liman:build:${buildId}:cancel`;
export const BUILD_CANCEL_TTL_SECONDS = 3600;
