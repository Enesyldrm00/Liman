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
  let running = 0;
  let maxRunning = 0;

  const deployer: Deployer = {
    async deploy(spec, hooks) {
      hooks.log("system", `fake deploy ${spec.imageRef}`);
      signals.push(hooks.signal);
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      try {
        await sleep(options.delayMs ?? 0, hooks.signal);
        if (options.failWith !== undefined) {
          throw new StepError(options.failWith);
        }
        deployed.push(spec);
      } finally {
        running -= 1;
      }
    },
  };

  return {
    deployer,
    deployed,
    signals,
    /** Most deploys that ever ran at the same time; the per-app lock keeps it at 1. */
    maxConcurrent: () => maxRunning,
    set(next: FakeDeployerOptions) {
      options = next;
      maxRunning = 0;
    },
  };
}
