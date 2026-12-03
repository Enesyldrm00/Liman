import { builds, safeError, type Database } from "@liman/db";
import {
  BUILD_CANCEL_TTL_SECONDS,
  WORKER_CANCELLABLE_BUILD_STATUSES,
  buildCancelKey,
  type BuildTrigger,
} from "@liman/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { PipelineQueue } from "../queue.js";

// A new build replaces the app's older ones the same way for a push (1.2) and a manual
// build (1.7): one function for each half, so the two paths cannot drift apart.

/** The transaction handle Drizzle passes to `db.transaction`. */
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Commit messages are for display; a longer one is cut so a row stays small. */
export const COMMIT_MESSAGE_MAX_LENGTH = 2000;
/** Author names come from git and are whatever the committer typed. */
export const COMMIT_AUTHOR_MAX_LENGTH = 255;

export interface NewBuild {
  appId: string;
  trigger: BuildTrigger;
  commitSha: string;
  commitMessage: string | null;
  commitAuthor: string | null;
  /** The webhook delivery a push build came from; null for a manual build. */
  deliveryId: string | null;
}

export interface ReplacedBuild {
  /** The new `queued` build; enqueue it after the commit. */
  buildId: string;
  /** Active builds of the app that should stop: set their cancel flags after the commit. */
  cancelFlags: string[];
}

/**
 * Inserts a `queued` build and cancels what it makes pointless (ROADMAP section 8). Runs
 * inside the caller's transaction, which should hold a lock on the app row.
 */
export async function replaceQueuedBuild(tx: Tx, build: NewBuild): Promise<ReplacedBuild> {
  // Scenario 1: a newer build makes the waiting one pointless. Conditional on the status,
  // so a build the worker claimed meanwhile is not touched here.
  await tx
    .update(builds)
    .set({ status: "cancelled", finishedAt: new Date() })
    .where(and(eq(builds.appId, build.appId), eq(builds.status, "queued")));

  // Scenario 2: builds already running get a cancel flag after the commit. A build in
  // `deploying` is left alone and finishes (scenario 3).
  const running = await tx
    .select({ id: builds.id })
    .from(builds)
    .where(
      and(eq(builds.appId, build.appId), inArray(builds.status, WORKER_CANCELLABLE_BUILD_STATUSES)),
    );

  const [inserted] = await tx
    .insert(builds)
    .values({
      ...build,
      commitMessage: build.commitMessage?.slice(0, COMMIT_MESSAGE_MAX_LENGTH) ?? null,
      commitAuthor: build.commitAuthor?.slice(0, COMMIT_AUTHOR_MAX_LENGTH) ?? null,
    })
    .returning({ id: builds.id });
  if (!inserted) {
    throw new Error("build insert returned no row");
  }
  return { buildId: inserted.id, cancelFlags: running.map((row) => row.id) };
}

/**
 * After the commit: sets the cancel flags, then queues the builds. Never throws. If Redis
 * fails here the builds still exist: the reconciler re-queues them (1.3), and a missed
 * flag only lets an old build finish.
 */
export async function startBuilds(
  deps: { redis: Pick<Redis, "multi">; pipeline: PipelineQueue },
  log: Logger,
  buildIds: readonly string[],
  cancelFlags: readonly string[],
): Promise<void> {
  if (cancelFlags.length > 0) {
    try {
      const multi = deps.redis.multi();
      for (const id of cancelFlags) {
        multi.set(buildCancelKey(id), "1", "EX", BUILD_CANCEL_TTL_SECONDS);
      }
      // ioredis reports per-command failures (READONLY, OOM) in the result, not by throwing.
      const replies = (await multi.exec()) ?? [];
      const failed = replies.filter(([err]) => err !== null).length;
      if (failed > 0) {
        log.error({ failed }, "could not set some build cancel flags");
      }
    } catch (error) {
      log.error({ err: safeError(error) }, "could not set build cancel flags");
    }
  }
  try {
    await deps.pipeline.addBuilds(buildIds);
  } catch (error) {
    log.error({ err: safeError(error) }, "could not queue builds; the reconciler will");
  }
}
