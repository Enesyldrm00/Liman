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
  /** The signal each deploy got, to check what stops a deploy and what does not. */
  const signals: AbortSignal[] = [];
  let options: FakeDeployerOptions = {};

  const deployer: Deployer = {
    async deploy(spec, hooks) {
      hooks.log("system", `fake deploy ${spec.imageRef}`);
      signals.push(hooks.signal);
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
    signals,
    set(next: FakeDeployerOptions) {
      options = next;
    },
  };
}
