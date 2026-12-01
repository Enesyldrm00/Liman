import { EnvDecryptError, errorFields } from "@liman/db";
import type { Logger } from "pino";
import { createMasker } from "../logs/lines.js";
import { STALE_MESSAGE, runDeployStep, type DeployStepDeps } from "./deploy.js";
import { AbortedError, StepError } from "./errors.js";
import {
  APP_DELETING_MESSAGE,
  ENV_DECRYPT_MESSAGE,
  INTERNAL_ERROR_MESSAGE,
  SHUTDOWN_MESSAGE,
} from "./run-build.js";
import {
  failRequestedDeployment,
  finishRequestedDeployment,
  pendingRequestedDeployment,
} from "./transitions.js";

// A `deploy` job (ROADMAP 1.5, section 9): a rollback or redeploy the user asked for. No
// build: the image of an earlier successful build is deployed with the env as it is now
// (ADR-0009), through the same deploy step as a build, lock and staleness check included.

export type DeploymentOutcome =
  /** Not pending any more (done, reaped, or the app is gone); nothing was done. */
  | "skipped"
  | "deployed"
  | "failed"
  /** Another party changed the row first; this run left it alone. */
  | "lost";

export interface DeploymentDeps extends DeployStepDeps {
  logger: Logger;
}

/**
 * Runs one requested deployment to a final state. A rollback has no build log, so the
 * deployer's lines go to the worker log (masked) and the reason of a failure to the
 * deployment's `error_message`, which the panel shows.
 */
export async function runDeployment(
  deps: DeploymentDeps,
  deploymentId: string,
  shutdown: AbortSignal,
): Promise<DeploymentOutcome> {
  const target = await pendingRequestedDeployment(deps.db, deploymentId);
  if (!target) {
    deps.logger.debug({ deploymentId }, "deployment is not pending any more, skipping");
    return "skipped";
  }
  const logger = deps.logger.child({
    deploymentId,
    appId: target.appId,
    kind: target.kind,
  });
  logger.info("deployment started");
  let mask = createMasker([]);

  const fail = async (message: string): Promise<DeploymentOutcome> => {
    const done = await failRequestedDeployment(deps.db, deploymentId, message);
    logger.info({ recorded: done }, "deployment failed");
    return done ? "failed" : "lost";
  };

  try {
    const step = {
      appId: target.appId,
      buildId: target.buildId,
      deploymentId,
      imageRef: target.imageRef,
    };
    const result = await runDeployStep(deps, step, {
      signal: shutdown,
      log: (stream, line) => {
        logger.debug({ stream }, mask(line));
      },
      addSecrets: (values) => {
        mask = createMasker(values);
      },
      finish: () => finishRequestedDeployment(deps.db, target.appId, deploymentId),
    });
    switch (result) {
      case "deployed":
        logger.info("deployment active");
        return "deployed";
      case "stale":
        return await fail(STALE_MESSAGE);
      case "app_deleting":
        return await fail(APP_DELETING_MESSAGE);
      case "lost":
        logger.warn("deployment was changed by someone else; leaving it");
        return "lost";
    }
  } catch (error) {
    if (error instanceof AbortedError || shutdown.aborted) return await fail(SHUTDOWN_MESSAGE);
    if (error instanceof StepError) return await fail(error.message);
    if (error instanceof EnvDecryptError) return await fail(ENV_DECRYPT_MESSAGE);
    logger.error(errorFields(error), "deployment failed with an unexpected error");
    return await fail(INTERNAL_ERROR_MESSAGE);
  }
}
