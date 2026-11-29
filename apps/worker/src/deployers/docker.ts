import { StepError } from "../pipeline/errors.js";
import type { Deployer } from "./deployer.js";

/** Shown on builds that reached `deploying` before the Docker deployer exists. */
export const DOCKER_DEPLOYER_PENDING_MESSAGE =
  "Deploying is not available yet: the Docker deployer arrives in ROADMAP 1.5";

/**
 * Placeholder until 1.5 (containers on `liman-apps`, worker-side health checks, Traefik
 * file switch). Until then a build that gets this far fails in `deploying` with a clear
 * message, and the image stays in the registry for a later rollback.
 */
export function createDockerDeployer(): Deployer {
  return {
    deploy() {
      return Promise.reject(new StepError(DOCKER_DEPLOYER_PENDING_MESSAGE));
    },
  };
}
