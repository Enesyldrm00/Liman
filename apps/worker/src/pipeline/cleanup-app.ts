import { apps, type Database, type DbClient } from "@liman/db";
import { and, eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { Deployer } from "../deployers/deployer.js";
import { acquireAppLock } from "./deploy-lock.js";

// `cleanup-app` (ROADMAP 1.1 and 1.5): removes an app the user deleted. The API marked it
// `deleting`; the worker removes what runs (containers, Traefik route), then the rows
// (builds, logs, deployments and env go with the app in one cascade). Images stay in the
// registry until the Phase 3 cleanup.

export type CleanupOutcome =
  | "removed"
  /** The app is gone already (a repeated job) or not marked for deletion. */
  | "skipped";

export interface CleanupDeps {
  db: Database;
  pool: DbClient["pool"];
  deployer: Deployer;
  logger: Logger;
}

const appStatus = async (db: Database, appId: string) =>
  (await db.select({ status: apps.status }).from(apps).where(eq(apps.id, appId)))[0]?.status;

/**
 * Runs under the app's deploy lock, so it never overlaps a deploy of the same app: a deploy
 * that holds the lock finishes first, one that waits for it then finds the app `deleting`
 * and stops. Throws if anything cannot be removed: the job fails and a repeated DELETE
 * retries it. The row is deleted last, so a failed job always leaves the app visible as
 * `deleting` instead of a row-less leftover container (1.1 note).
 */
export async function runCleanup(
  deps: CleanupDeps,
  appId: string,
  shutdown: AbortSignal,
): Promise<CleanupOutcome> {
  const logger = deps.logger.child({ appId });
  if ((await appStatus(deps.db, appId)) !== "deleting") {
    logger.debug("app is gone or not being deleted, skipping cleanup");
    return "skipped";
  }
  const lock = await acquireAppLock(deps.pool, appId, { signal: shutdown });
  try {
    if ((await appStatus(deps.db, appId)) !== "deleting") return "skipped";
    await deps.deployer.removeApp(appId);
    await deps.db.delete(apps).where(and(eq(apps.id, appId), eq(apps.status, "deleting")));
    logger.info("app removed");
    return "removed";
  } finally {
    await lock.release();
  }
}
