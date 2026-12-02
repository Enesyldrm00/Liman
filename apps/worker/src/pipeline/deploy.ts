import { deployments, errorFields, type Database, type DbClient, type EnvCipher } from "@liman/db";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { Deployer } from "../deployers/deployer.js";
import type { LineSink } from "../logs/lines.js";
import { acquireAppLock } from "./deploy-lock.js";
import { loadEnv } from "./env-secrets.js";
import { StepError } from "./errors.js";
import { isDeployStale, readDeployApp } from "./transitions.js";

// The deploy step shared by builds and by rollback/redeploy jobs (ROADMAP 1.5, section 8):
// take the app's deploy lock, look at the app and at what is live now, then let the
// Deployer start the new version and record the result while still holding the lock.

export const LOCK_WAIT_MESSAGE = "Waiting for another deploy of this app to finish";
export const STALE_MESSAGE = "Skipped: a newer version of this app is already live";
export const LOCK_LOST_MESSAGE =
  "Lost the app's deploy lock (the database connection dropped); the new version was not kept";

export interface DeployStepDeps {
  db: Database;
  /** For the advisory lock, which needs one connection for its whole duration. */
  pool: DbClient["pool"];
  deployer: Deployer;
  envCipher: EnvCipher;
  logger: Logger;
}

/** The `pending` deployment to carry out. */
export interface DeployTarget {
  readonly appId: string;
  readonly buildId: string;
  readonly deploymentId: string;
  readonly imageRef: string;
}

export interface DeployStepHooks {
  /** Shutdown (and, for builds, losing the build to the reaper) stops the wait and the deploy. */
  readonly signal: AbortSignal;
  readonly log: LineSink;
  /** The env values, decrypted for the container; the caller masks them in its log. */
  addSecrets(values: readonly string[]): void;
  /**
   * Records the new deployment as `active` (one transaction, ROADMAP section 8). False when
   * the row was changed by someone else meanwhile.
   */
  finish(): Promise<boolean>;
}

export type DeployStepResult =
  | "deployed"
  /** A newer intent is live (scenario 4); nothing was started. */
  | "stale"
  /** The app is being deleted, or is gone; nothing was started. */
  | "app_deleting"
  /** `finish` found the rows changed by someone else. */
  | "lost";

/**
 * Runs one deploy under the app's deploy lock. A deployer failure (`StepError`, e.g. the
 * health check) and an abort propagate to the caller, which records them; the lock is
 * released on every path.
 */
export async function runDeployStep(
  deps: DeployStepDeps,
  target: DeployTarget,
  hooks: DeployStepHooks,
): Promise<DeployStepResult> {
  const lock = await acquireAppLock(deps.pool, target.appId, {
    signal: hooks.signal,
    onWait: () => {
      hooks.log("system", LOCK_WAIT_MESSAGE);
    },
  });
  try {
    const app = await readDeployApp(deps.db, target.appId);
    if (app?.status !== "active") return "app_deleting";
    if (await isDeployStale(deps.db, target.deploymentId)) return "stale";

    const env = await loadEnv(deps.db, deps.envCipher, target.appId);
    hooks.addSecrets(Object.values(env));

    const switched = await deps.deployer.deploy(
      {
        ...target,
        subdomain: app.subdomain,
        port: app.port,
        healthPath: app.healthPath,
        env,
      },
      { signal: hooks.signal, log: hooks.log },
    );
    // The new version is serving; the old one still runs. The database decides which one
    // stays (ROADMAP section 8): only after the transaction is the old one stopped.
    if (lock.lost()) {
      // Another deploy of this app may be running now; recording ours could make it live
      // next to that one, and either could retire the other's container.
      await revert(deps, target, switched);
      throw new StepError(LOCK_LOST_MESSAGE);
    }
    let recorded: boolean;
    try {
      recorded = await hooks.finish();
    } catch (error) {
      // The COMMIT may have gone through with only its answer lost: read the row back
      // before undoing anything (1.5 review).
      const status = await deploymentStatus(deps.db, target.deploymentId);
      if (status === "active") {
        deps.logger.warn(
          { appId: target.appId, deploymentId: target.deploymentId, ...errorFields(error) },
          "the deployment was recorded although its transaction reported an error",
        );
        recorded = true;
      } else if (status === "unknown") {
        // Both versions are healthy and the old one still runs: leave them be. The next
        // deploy or the startup reconcile makes what runs match the database.
        deps.logger.error(
          { appId: target.appId, deploymentId: target.deploymentId, ...errorFields(error) },
          "could not tell whether the deployment was recorded; leaving both versions running",
        );
        throw error;
      } else {
        await revert(deps, target, switched);
        throw error;
      }
    }
    if (!recorded) {
      await revert(deps, target, switched);
      return "lost";
    }
    try {
      await switched.retireOld();
    } catch (error) {
      // The new version is live and recorded; a leftover old container is removed by the
      // next deploy or the startup reconcile.
      deps.logger.warn(
        { appId: target.appId, ...errorFields(error) },
        "could not retire the old version",
      );
    }
    return "deployed";
  } finally {
    await lock.release();
  }
}

async function revert(
  deps: DeployStepDeps,
  target: DeployTarget,
  switched: { revert(): Promise<void> },
): Promise<void> {
  try {
    await switched.revert();
  } catch (error) {
    // What runs no longer matches the database; the startup reconcile puts it right.
    deps.logger.error(
      { appId: target.appId, deploymentId: target.deploymentId, ...errorFields(error) },
      "could not revert a deploy the database did not record",
    );
  }
}

/** The deployment's status now; "unknown" when the database cannot be read either. */
async function deploymentStatus(db: Database, deploymentId: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ status: deployments.status })
      .from(deployments)
      .where(eq(deployments.id, deploymentId));
    return row?.status ?? null;
  } catch {
    return "unknown";
  }
}
