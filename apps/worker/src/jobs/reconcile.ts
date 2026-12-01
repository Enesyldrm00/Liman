import {
  EnvDecryptError,
  apps,
  deployments,
  errorFields,
  type Database,
  type DbClient,
  type EnvCipher,
} from "@liman/db";
import { and, eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { Deployer, LiveDeployment } from "../deployers/deployer.js";
import { tryAcquireAppLock } from "../pipeline/deploy-lock.js";
import { loadEnv } from "../pipeline/env-secrets.js";

// Startup reconcile (ROADMAP section 9): the database says which deployment of every app
// is active; the worker makes the containers and routes match. A missing or stopped
// container of an active deployment is started again, containers and routes that belong to
// nothing live are removed. This loop is by hand what Kubernetes controllers do all the
// time in Phase 2 (desired state in the API, a loop that converges to it).

export interface ReconcileDeps {
  db: Database;
  pool: DbClient["pool"];
  deployer: Deployer;
  envCipher: EnvCipher;
  logger: Logger;
}

export interface ReconcileSummary {
  restarted: number;
  removed: number;
  /** Apps whose deploy lock was taken (a deploy under way) or that are being deleted. */
  skipped: number;
}

/** Apps with an active deployment, plus every app the deployer has something for. */
async function appsToCheck(deps: ReconcileDeps): Promise<string[]> {
  const live = await deps.db
    .select({ appId: deployments.appId })
    .from(deployments)
    .where(eq(deployments.status, "active"));
  const found = await deps.deployer.appsWithResources();
  return [...new Set([...live.map((row) => row.appId), ...found])];
}

/** The active deployment of `appId` as the deployer needs it; null when it has none. */
async function liveDeployment(deps: ReconcileDeps, appId: string): Promise<LiveDeployment | null> {
  const [row] = await deps.db
    .select({
      deploymentId: deployments.id,
      buildId: deployments.buildId,
      imageRef: deployments.imageRef,
      subdomain: apps.subdomain,
      port: apps.port,
    })
    .from(deployments)
    .innerJoin(apps, eq(apps.id, deployments.appId))
    .where(and(eq(deployments.appId, appId), eq(deployments.status, "active")));
  if (!row) return null;
  return { appId, ...row, env: await loadEnv(deps.db, deps.envCipher, appId) };
}

/**
 * One pass over all apps. Each app is handled under its deploy lock, taken only if free:
 * an app whose deploy is running is left to that deploy. Apps being deleted are left to
 * their cleanup job. Errors are logged per app; the pass goes on.
 */
export async function reconcileApps(deps: ReconcileDeps): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { restarted: 0, removed: 0, skipped: 0 };
  for (const appId of await appsToCheck(deps)) {
    const lock = await tryAcquireAppLock(deps.pool, appId);
    if (!lock) {
      summary.skipped += 1;
      continue;
    }
    try {
      const [app] = await deps.db
        .select({ status: apps.status })
        .from(apps)
        .where(eq(apps.id, appId));
      if (app?.status === "deleting") {
        summary.skipped += 1;
        continue;
      }
      // No row: the app is gone, so whatever runs for it is removed.
      const live = app ? await liveDeployment(deps, appId) : null;
      const report = await deps.deployer.reconcile([appId], live ? [live] : []);
      summary.restarted += report.restarted.length;
      summary.removed += report.removed.length;
      if (report.restarted.length > 0 || report.removed.length > 0) {
        deps.logger.warn({ appId, ...report }, "reconciled app containers");
      }
    } catch (error) {
      const reason = error instanceof EnvDecryptError ? "env cannot be decrypted" : undefined;
      deps.logger.error({ appId, reason, ...errorFields(error) }, "could not reconcile app");
    } finally {
      await lock.release();
    }
  }
  return summary;
}
