import { StepError, sleep } from "../pipeline/errors.js";
import type { DeploySpec, Deployer } from "./deployer.js";

export interface FakeDeployerOptions {
  delayMs?: number;
  /** Fail every deploy with this (user-visible) message, like a failed health check. */
  failWith?: string;
}

/** A Deployer for tests: records what it was asked to deploy. */
export function createFakeDeployer() {
  const deployed: DeploySpec[] = [];
  let options: FakeDeployerOptions = {};

  const deployer: Deployer = {
    async deploy(spec, hooks) {
      hooks.log("system", `fake deploy ${spec.imageRef}`);
      await sleep(options.delayMs ?? 0, hooks.signal);
      if (options.failWith !== undefined) {
        throw new StepError(options.failWith);
      }
      deployed.push(spec);
    },
  };

  return {
    deployer,
    deployed,
    set(next: FakeDeployerOptions) {
      options = next;
    },
  };
}
