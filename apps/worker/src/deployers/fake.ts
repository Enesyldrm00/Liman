import { StepError, sleep } from "../pipeline/errors.js";
import type { DeploySpec, Deployer, LiveDeployment } from "./deployer.js";

export interface FakeDeployerOptions {
  delayMs?: number;
  /** Fail every deploy with this (user-visible) message, like a failed health check. */
  failWith?: string;
}

/**
 * A Deployer for tests: no Docker. It keeps what "runs" in memory: the deployment each app
 * serves traffic from and the containers that exist, so tests can check that the old
 * version keeps serving after a failed deploy and that a cleanup leaves nothing behind.
 */
export function createFakeDeployer() {
  const deployed: DeploySpec[] = [];
  /** The signal each deploy got, to check what stops a deploy and what does not. */
  const signals: AbortSignal[] = [];
  /** appId → deployment ID that receives the app's traffic. */
  const serving = new Map<string, string>();
  /** Containers by deployment ID. */
  const containers = new Map<string, { appId: string; running: boolean }>();
  const reverted: string[] = [];
  let options: FakeDeployerOptions = {};
  let running = 0;
  let maxRunning = 0;

  const removeAppContainers = (appId: string, keep: string | null) => {
    const removed: string[] = [];
    for (const [id, container] of containers) {
      if (container.appId === appId && id !== keep) {
        containers.delete(id);
        removed.push(id);
      }
    }
    return removed;
  };

  const deployer: Deployer = {
    async deploy(spec, hooks) {
      hooks.log("system", `fake deploy ${spec.imageRef}`);
      signals.push(hooks.signal);
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      containers.set(spec.deploymentId, { appId: spec.appId, running: true });
      try {
        await sleep(options.delayMs ?? 0, hooks.signal);
        if (options.failWith !== undefined) {
          throw new StepError(options.failWith);
        }
      } catch (error) {
        containers.delete(spec.deploymentId);
        throw error;
      } finally {
        running -= 1;
      }
      const previous = serving.get(spec.appId);
      serving.set(spec.appId, spec.deploymentId);
      deployed.push(spec);
      return {
        retireOld() {
          removeAppContainers(spec.appId, spec.deploymentId);
          return Promise.resolve();
        },
        revert() {
          reverted.push(spec.deploymentId);
          if (previous === undefined) serving.delete(spec.appId);
          else serving.set(spec.appId, previous);
          containers.delete(spec.deploymentId);
          return Promise.resolve();
        },
      };
    },

    removeApp(appId) {
      serving.delete(appId);
      removeAppContainers(appId, null);
      return Promise.resolve();
    },

    appsWithResources() {
      const apps = new Set([...serving.keys()]);
      for (const container of containers.values()) apps.add(container.appId);
      return Promise.resolve([...apps]);
    },

    reconcile(appIds, live: readonly LiveDeployment[]) {
      const restarted: string[] = [];
      const removed: string[] = [];
      for (const appId of appIds) {
        const deployment = live.find((d) => d.appId === appId);
        if (!deployment) {
          serving.delete(appId);
          removed.push(...removeAppContainers(appId, null));
          continue;
        }
        const container = containers.get(deployment.deploymentId);
        if (!container?.running) {
          containers.set(deployment.deploymentId, { appId, running: true });
          restarted.push(deployment.deploymentId);
        }
        serving.set(appId, deployment.deploymentId);
        removed.push(...removeAppContainers(appId, deployment.deploymentId));
      }
      return Promise.resolve({ restarted, removed });
    },
  };

  return {
    deployer,
    deployed,
    signals,
    serving,
    containers,
    reverted,
    /** Most deploys that ever ran at the same time; the per-app lock keeps it at 1. */
    maxConcurrent: () => maxRunning,
    set(next: FakeDeployerOptions) {
      options = next;
      maxRunning = 0;
    },
    /** Forgets everything that "runs"; called between tests. */
    reset() {
      options = {};
      maxRunning = 0;
      serving.clear();
      containers.clear();
      reverted.length = 0;
    },
  };
}
