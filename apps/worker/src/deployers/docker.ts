import type { Logger } from "pino";
import { createMasker } from "../logs/lines.js";
import { StepError } from "../pipeline/errors.js";
import {
  containerLogTail,
  containerName,
  deploymentHost,
  ensureImage,
  inspectContainer,
  keepRunning,
  listAppContainers,
  removeContainer,
  startAppContainer,
  stopAndRemove,
  type AppContainerSpec,
} from "./containers.js";
import type { Deployer, DeploySpec, LiveDeployment } from "./deployer.js";
import { DockerApiError, createDockerApi, dockerCall, type DockerApi } from "./docker-api.js";
import { HEALTHY_IN_A_ROW, healthUrl, waitHealthy, type HealthProbe } from "./health.js";
import {
  listRouteApps,
  readRoute,
  removeRoute,
  restoreRoute,
  routeFile,
  upstreamUrl,
  waitForRoute,
  writeRoute,
} from "./traefik.js";

/** ROADMAP 1.5: on an early exit, this many of the container's last lines go to the log. */
export const EXIT_LOG_LINES = 50;

/** User apps' network (ROADMAP section 5); Traefik and the worker are on it too. */
export const APPS_NETWORK = "liman-apps";

export interface DockerDeployerOptions {
  logger: Logger;
  /** Traefik's dynamic directory (`TRAEFIK_DYNAMIC_DIR`). */
  dynamicDir: string;
  /** Apps are served at `<subdomain>.<baseDomain>` (`LIMAN_BASE_DOMAIN`). */
  baseDomain: string;
  /**
   * Traefik's API, asked whether the new route is loaded. Null skips the wait (tests
   * without Traefik).
   */
  traefikApiUrl: string | null;
  memoryMb: number;
  cpus: number;
  /** `DEPLOY_HEALTH_TIMEOUT_SECONDS`, in ms. */
  healthTimeoutMs: number;
  api?: DockerApi;
  network?: string;
  healthIntervalMs?: number;
  routeWaitMs?: number;
  probe?: HealthProbe;
  /**
   * Host and port the worker probes for a deployment. Default: its alias on the apps
   * network. Tests running outside that network give the container's IP instead.
   */
  healthTarget?: (deploymentId: string, port: number) => Promise<{ host: string; port: number }>;
}

/** A Docker failure as a message for the user; the daemon's text names the problem. */
function dockerStepError(error: unknown, what: string, mask: (line: string) => string): Error {
  if (error instanceof DockerApiError) {
    return new StepError(mask(`${what}: ${error.message}`));
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Phase 1 deployer (ROADMAP 1.5, ADR-0008): one container per deployment on `liman-apps`,
 * health-checked by the worker, behind a Traefik file route that is swapped atomically.
 */
export function createDockerDeployer(options: DockerDeployerOptions): Deployer {
  const api = options.api ?? createDockerApi();
  const network = options.network ?? APPS_NETWORK;
  const dir = options.dynamicDir;
  const healthTarget =
    options.healthTarget ??
    ((deploymentId: string, port: number) =>
      Promise.resolve({ host: deploymentHost(deploymentId), port }));

  const host = (subdomain: string) => `${subdomain}.${options.baseDomain}`;
  const route = (spec: Pick<DeploySpec, "appId" | "deploymentId" | "subdomain" | "port">) =>
    routeFile(
      spec.appId,
      host(spec.subdomain),
      upstreamUrl(deploymentHost(spec.deploymentId), spec.port),
    );

  const containerSpec = (spec: LiveDeployment): AppContainerSpec => ({
    appId: spec.appId,
    buildId: spec.buildId,
    deploymentId: spec.deploymentId,
    imageRef: spec.imageRef,
    port: spec.port,
    env: spec.env,
    network,
    memoryMb: options.memoryMb,
    cpus: options.cpus,
  });

  /** Restores the previous route and waits for Traefik to serve it again (see restoreRoute). */
  async function putBackRoute(appId: string, previous: string | null) {
    const confirmed = await restoreRoute({
      dir,
      appId,
      previous,
      apiUrl: options.traefikApiUrl,
      ...(options.routeWaitMs === undefined ? {} : { timeoutMs: options.routeWaitMs }),
    });
    if (!confirmed) {
      options.logger.warn({ appId }, "Traefik did not confirm the restored route in time");
    }
  }

  /** Removes every container of the app except `keep`; errors are logged, not thrown. */
  async function retire(appId: string, keep: string | null, graceful: boolean) {
    const removed: string[] = [];
    for (const container of await listAppContainers(api, appId)) {
      if (container.name === keep) continue;
      try {
        if (graceful) await stopAndRemove(api, container.name);
        else await removeContainer(api, container.name);
        removed.push(container.name);
      } catch (error) {
        options.logger.warn(
          { appId, container: container.name, errorMessage: (error as Error).message },
          "could not remove an old app container",
        );
      }
    }
    return removed;
  }

  return {
    async deploy(spec, hooks) {
      const mask = createMasker(Object.values(spec.env));
      const name = containerName(spec.appId, spec.deploymentId);

      hooks.log("system", `Pulling ${spec.imageRef}`);
      try {
        await ensureImage(api, spec.imageRef);
      } catch (error) {
        throw dockerStepError(error, "Could not pull the image", mask);
      }

      hooks.log("system", `Starting container ${name}`);
      try {
        await startAppContainer(api, containerSpec(spec));
      } catch (error) {
        await removeContainer(api, name).catch(() => undefined);
        throw dockerStepError(error, "Could not start the container", mask);
      }

      let previous: string | null = null;
      let switched = false;
      try {
        const target = await healthTarget(spec.deploymentId, spec.port);
        hooks.log("system", `Checking health at ${spec.healthPath} on port ${String(spec.port)}`);
        const health = await waitHealthy({
          url: healthUrl(target.host, target.port, spec.healthPath),
          state: () => inspectContainer(api, name),
          signal: hooks.signal,
          log: hooks.log,
          timeoutMs: options.healthTimeoutMs,
          ...(options.healthIntervalMs === undefined
            ? {}
            : { intervalMs: options.healthIntervalMs }),
          ...(options.probe ? { probe: options.probe } : {}),
        });
        if (!health.healthy) {
          if (health.reason === "exited") {
            const { state } = health;
            hooks.log(
              "system",
              `Container exited with code ${String(state.exitCode)}; its last lines:`,
            );
            const tail = await containerLogTail(api, name, EXIT_LOG_LINES).catch(() => []);
            for (const entry of tail) hooks.log(entry.stream, entry.line);
            const why = state.oomKilled ? " (out of memory)" : "";
            throw new StepError(
              mask(
                [
                  `The container exited with code ${String(state.exitCode)}${why} before it was healthy`,
                  ...tail.slice(-15).map((entry) => entry.line),
                ].join("\n"),
              ),
            );
          }
          const seconds = Math.round(options.healthTimeoutMs / 1000);
          throw new StepError(
            `Health check failed: no ${String(HEALTHY_IN_A_ROW)} healthy answers in a row on ${spec.healthPath} within ${String(seconds)} seconds (last: ${health.last})`,
          );
        }

        await keepRunning(api, name);
        // Healthy: move traffic. The old route is kept to put back on a revert.
        previous = await readRoute(dir, spec.appId);
        await writeRoute(dir, spec.appId, route(spec));
        switched = true;
        if (options.traefikApiUrl !== null) {
          const loaded = await waitForRoute({
            apiUrl: options.traefikApiUrl,
            appId: spec.appId,
            upstream: upstreamUrl(deploymentHost(spec.deploymentId), spec.port),
            signal: hooks.signal,
            ...(options.routeWaitMs === undefined ? {} : { timeoutMs: options.routeWaitMs }),
          });
          if (!loaded) throw new StepError("Traefik did not load the new route in time");
        }
        hooks.log("system", `Traffic switched to ${name}`);
      } catch (error) {
        // The new version never became the live one: put the old route back, drop the new
        // container. The old container was not touched.
        if (switched) {
          await putBackRoute(spec.appId, previous).catch((restoreError: unknown) => {
            options.logger.error(
              { appId: spec.appId, errorMessage: (restoreError as Error).message },
              "could not restore the previous route",
            );
          });
        }
        await removeContainer(api, name).catch((removeError: unknown) => {
          options.logger.warn(
            { appId: spec.appId, container: name, errorMessage: (removeError as Error).message },
            "could not remove the failed container",
          );
        });
        throw error;
      }

      return {
        async retireOld() {
          const removed = await retire(spec.appId, name, true);
          for (const old of removed) hooks.log("system", `Stopped and removed ${old}`);
        },
        async revert() {
          await putBackRoute(spec.appId, previous);
          await removeContainer(api, name);
        },
      };
    },

    async removeApp(appId) {
      await removeRoute(dir, appId);
      for (const container of await listAppContainers(api, appId)) {
        await removeContainer(api, container.name);
      }
    },

    async appsWithResources() {
      const fromContainers = (await listAppContainers(api)).map((c) => c.appId);
      return [...new Set([...fromContainers, ...(await listRouteApps(dir))])];
    },

    async reconcile(appIds, live) {
      const restarted: string[] = [];
      const removed: string[] = [];
      for (const appId of appIds) {
        const deployment = live.find((d) => d.appId === appId);
        if (!deployment) {
          await removeRoute(dir, appId);
          removed.push(...(await retire(appId, null, false)));
          continue;
        }
        const name = containerName(appId, deployment.deploymentId);
        const containers = await listAppContainers(api, appId);
        const current = containers.find((c) => c.name === name);
        if (!current) {
          await ensureImage(api, deployment.imageRef);
          await startAppContainer(api, containerSpec(deployment));
          await keepRunning(api, name);
          restarted.push(deployment.deploymentId);
        } else if (!current.running) {
          await dockerCall(api, "POST", `/containers/${name}/start`, { ok: [304] });
          restarted.push(deployment.deploymentId);
        }
        const expected = route(deployment);
        if ((await readRoute(dir, appId)) !== expected) {
          await writeRoute(dir, appId, expected);
        }
        removed.push(...(await retire(appId, name, false)));
      }
      return { restarted, removed };
    },
  };
}
