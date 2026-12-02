import { DockerApiError, demuxLogs, dockerCall, dockerJson, type DockerApi } from "./docker-api.js";

// App containers on the host's Docker daemon (ROADMAP 1.5, Phase 1).

/** Labels on every app container; listing and cleanup select by them. */
export const LABEL_APP_ID = "liman.app-id";
export const LABEL_BUILD_ID = "liman.build-id";
export const LABEL_DEPLOYMENT_ID = "liman.deployment-id";

/** ROADMAP 1.5: at most this many processes per app container (fork bombs). */
export const APP_PIDS_LIMIT = 256;
/** ROADMAP 1.5: the old container gets SIGTERM and this long before it is killed. */
export const STOP_GRACE_SECONDS = 25;
/** Container log rotation: an app printing in a loop must not fill the host's disk. */
/**
 * Linux capabilities an app keeps; Docker's other defaults are dropped (1.5 security audit).
 * NET_RAW is the one that mattered: with it an app can spoof ARP on liman-apps and read
 * other apps' traffic. The rest covers images that start as root and then drop to their
 * own user or fix file ownership. Close to Kubernetes' "restricted" profile (Phase 2).
 */
export const APP_CAPABILITIES = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "SETGID",
  "SETUID",
  "NET_BIND_SERVICE",
] as const;
const LOG_MAX_SIZE = "10m";
const LOG_MAX_FILES = "3";

const NAME_PREFIX = "liman-app-";

/** ROADMAP 1.5: `liman-app-<appId>-<deploymentId>`. */
export const containerName = (appId: string, deploymentId: string) =>
  `${NAME_PREFIX}${appId}-${deploymentId}`;

/**
 * The name the deployment answers to on the apps network: health checks and Traefik use it.
 * Not the container name: at 83 characters that is longer than a DNS label may be (63), and
 * resolvers such as musl's refuse it. `d-` + UUID is 38.
 */
export const deploymentHost = (deploymentId: string) => `d-${deploymentId}`;

export interface AppContainerSpec {
  readonly appId: string;
  readonly buildId: string;
  readonly deploymentId: string;
  /** A digest reference; what is pulled and run is exactly what was built. */
  readonly imageRef: string;
  readonly port: number;
  /** The app's decrypted env; `PORT` is added (and wins). */
  readonly env: Readonly<Record<string, string>>;
  readonly network: string;
  readonly memoryMb: number;
  readonly cpus: number;
}

/** `POST /containers/create` body. Pure, so the limits are unit-tested. */
export function containerConfig(spec: AppContainerSpec) {
  const env = { ...spec.env, PORT: String(spec.port) };
  const memory = spec.memoryMb * 1024 * 1024;
  return {
    Image: spec.imageRef,
    Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
    Labels: {
      // Docker merges the image's LABELs into the container's; one with
      // `traefik.enable=true` would put its own route on :80, e.g. for the panel's host
      // (1.5 security audit). A label given at create wins over the image's. Traefik's
      // docker provider also ignores app containers (infra/traefik/traefik.yml).
      "traefik.enable": "false",
      [LABEL_APP_ID]: spec.appId,
      [LABEL_BUILD_ID]: spec.buildId,
      [LABEL_DEPLOYMENT_ID]: spec.deploymentId,
    },
    HostConfig: {
      NetworkMode: spec.network,
      // Not restarted while it is being health-checked: a crash then leaves the container
      // exited with its real exit code and its log once. `keepRunning` switches to
      // `unless-stopped` (ROADMAP 1.5) once the version is healthy.
      RestartPolicy: { Name: "no" },
      Memory: memory,
      // Equal to Memory: no swap on top of the limit.
      MemorySwap: memory,
      NanoCpus: Math.round(spec.cpus * 1e9),
      PidsLimit: APP_PIDS_LIMIT,
      Privileged: false,
      // setuid binaries cannot raise privileges inside the container.
      SecurityOpt: ["no-new-privileges"],
      CapDrop: ["ALL"],
      CapAdd: [...APP_CAPABILITIES],
      LogConfig: {
        Type: "json-file",
        Config: { "max-size": LOG_MAX_SIZE, "max-file": LOG_MAX_FILES },
      },
    },
    NetworkingConfig: {
      EndpointsConfig: { [spec.network]: { Aliases: [deploymentHost(spec.deploymentId)] } },
    },
  };
}

/** `repo@sha256:…` → the `fromImage` and `tag` query of `POST /images/create`. */
function pullQuery(imageRef: string): string {
  const at = imageRef.lastIndexOf("@");
  if (at < 0) throw new Error("image reference must be a digest");
  return new URLSearchParams({
    fromImage: imageRef.slice(0, at),
    tag: imageRef.slice(at + 1),
  }).toString();
}

/**
 * Pulls the image unless the daemon has it. The pull answers 200 and reports failures as
 * `{"error": …}` lines in its progress stream, so the stream is read to the end.
 */
export async function ensureImage(api: DockerApi, imageRef: string): Promise<void> {
  const present = await api.raw("GET", `/images/${encodeURIComponent(imageRef)}/json`);
  if (present.status === 200) return;
  const response = await dockerCall(api, "POST", `/images/create?${pullQuery(imageRef)}`, {
    timeoutMs: 10 * 60_000,
  });
  for (const line of response.body.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as { error?: unknown };
      if (typeof event.error === "string") throw new DockerApiError(500, event.error);
    } catch (error) {
      if (error instanceof DockerApiError) throw error;
    }
  }
}

/**
 * Creates and starts the container. A container left over with the same name (the same
 * deployment, run again after a worker crash) is removed first.
 */
export async function startAppContainer(api: DockerApi, spec: AppContainerSpec): Promise<string> {
  const name = containerName(spec.appId, spec.deploymentId);
  const create = () =>
    dockerJson<{ Id: string }>(api, "POST", `/containers/create?name=${name}`, {
      body: containerConfig(spec),
    });
  try {
    await create();
  } catch (error) {
    if (!(error instanceof DockerApiError) || error.status !== 409) throw error;
    await removeContainer(api, name);
    await create();
  }
  await dockerCall(api, "POST", `/containers/${name}/start`, { ok: [304] });
  return name;
}

/** ROADMAP 1.5: a healthy version restarts with the daemon and after crashes. */
export async function keepRunning(api: DockerApi, name: string): Promise<void> {
  await dockerCall(api, "POST", `/containers/${name}/update`, {
    body: { RestartPolicy: { Name: "unless-stopped" } },
  });
}

export interface ContainerState {
  readonly running: boolean;
  /** Exited (or restarting after an exit): it will not answer health checks now. */
  readonly exited: boolean;
  readonly exitCode: number;
  readonly oomKilled: boolean;
  readonly restartCount: number;
}

/** Null when the container does not exist. */
export async function inspectContainer(
  api: DockerApi,
  name: string,
): Promise<ContainerState | null> {
  try {
    const info = await dockerJson<{
      State: {
        Status: string;
        Running: boolean;
        Restarting: boolean;
        ExitCode: number;
        OOMKilled: boolean;
      };
      RestartCount: number;
    }>(api, "GET", `/containers/${name}/json`);
    const state = info.State;
    return {
      running: state.Running && !state.Restarting,
      exited:
        state.Restarting ||
        state.Status === "exited" ||
        state.Status === "dead" ||
        info.RestartCount > 0,
      exitCode: state.ExitCode,
      oomKilled: state.OOMKilled,
      restartCount: info.RestartCount,
    };
  } catch (error) {
    if (error instanceof DockerApiError && error.status === 404) return null;
    throw error;
  }
}

/** The last `lines` lines of the container's stdout and stderr, oldest first. */
export async function containerLogTail(
  api: DockerApi,
  name: string,
  lines: number,
): Promise<{ stream: "stdout" | "stderr"; line: string }[]> {
  const response = await dockerCall(
    api,
    "GET",
    `/containers/${name}/logs?stdout=1&stderr=1&tail=${String(lines)}`,
  );
  const out: { stream: "stdout" | "stderr"; line: string }[] = [];
  for (const frame of demuxLogs(response.body)) {
    for (const line of frame.text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n")) {
      out.push({ stream: frame.stream, line });
    }
  }
  return out.slice(-lines);
}

/** SIGTERM, up to {@link STOP_GRACE_SECONDS} to exit, then SIGKILL; then removed. */
export async function stopAndRemove(api: DockerApi, name: string): Promise<void> {
  await dockerCall(api, "POST", `/containers/${name}/stop?t=${String(STOP_GRACE_SECONDS)}`, {
    ok: [304, 404],
    timeoutMs: (STOP_GRACE_SECONDS + 15) * 1000,
  });
  await removeContainer(api, name);
}

/** Removes the container at once (killed if running). Already gone is fine. */
export async function removeContainer(api: DockerApi, name: string): Promise<void> {
  await dockerCall(api, "DELETE", `/containers/${name}?force=true&v=true`, { ok: [404] });
}

export interface AppContainer {
  readonly name: string;
  readonly appId: string;
  readonly deploymentId: string;
  readonly running: boolean;
}

/** Liman's app containers, of one app or of all apps. */
export async function listAppContainers(api: DockerApi, appId?: string): Promise<AppContainer[]> {
  const filters = JSON.stringify({
    label: [appId === undefined ? LABEL_APP_ID : `${LABEL_APP_ID}=${appId}`],
  });
  const rows = await dockerJson<
    { Names: string[]; Labels: Record<string, string>; State: string }[]
  >(api, "GET", `/containers/json?all=true&filters=${encodeURIComponent(filters)}`);
  return rows.flatMap((row) => {
    const name = row.Names[0]?.replace(/^\//, "");
    const app = row.Labels[LABEL_APP_ID];
    const deployment = row.Labels[LABEL_DEPLOYMENT_ID];
    if (!name?.startsWith(NAME_PREFIX) || !app || !deployment) return [];
    return [{ name, appId: app, deploymentId: deployment, running: row.State === "running" }];
  });
}
