/** App container settings and the Docker API calls behind them, with a scripted daemon. */
import { describe, expect, it } from "vitest";
import {
  APP_PIDS_LIMIT,
  containerConfig,
  containerLogTail,
  containerName,
  deploymentHost,
  ensureImage,
  inspectContainer,
  keepRunning,
  listAppContainers,
  startAppContainer,
  type AppContainerSpec,
} from "./containers.js";
import {
  DockerApiError,
  demuxLogs,
  dockerEndpoint,
  type DockerApi,
  type DockerResponse,
} from "./docker-api.js";

const APP = "0b1e9f3a-6a51-4f7e-9d43-3f2c7f6f1a01";
const DEPLOYMENT = "7c2d4e6f-8a9b-4c0d-9e1f-2a3b4c5d6e7f";
const IMAGE = `localhost:5000/liman/app-${APP}@sha256:${"a".repeat(64)}`;

const spec: AppContainerSpec = {
  appId: APP,
  buildId: "b0000000-0000-4000-8000-000000000001",
  deploymentId: DEPLOYMENT,
  imageRef: IMAGE,
  port: 8080,
  env: { DATABASE_URL: "postgres://x", PEM: "line 1\nline 2", PORT: "1" },
  network: "liman-apps",
  memoryMb: 256,
  cpus: 0.5,
};

type Handler = (method: string, path: string, body: unknown) => DockerResponse;

/** A DockerApi that answers from `handler` and records the calls. */
function scripted(handler: Handler) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const api: DockerApi = {
    raw(method, path, options = {}) {
      calls.push({ method, path, body: options.body });
      return Promise.resolve(handler(method, path, options.body));
    },
  };
  return { api, calls };
}

const json = (status: number, value: unknown): DockerResponse => ({
  status,
  body: Buffer.from(JSON.stringify(value)),
});

describe("container settings (ROADMAP 1.5)", () => {
  it("names the container after app and deployment, and gives it a short DNS alias", () => {
    expect(containerName(APP, DEPLOYMENT)).toBe(`liman-app-${APP}-${DEPLOYMENT}`);
    expect(deploymentHost(DEPLOYMENT)).toHaveLength(38);
    const config = containerConfig(spec);
    expect(config.NetworkingConfig.EndpointsConfig["liman-apps"]?.Aliases).toEqual([
      `d-${DEPLOYMENT}`,
    ]);
  });

  it("switches to unless-stopped once healthy (keepRunning)", async () => {
    const { api, calls } = scripted(() => ({ status: 200, body: Buffer.from("{}") }));
    await keepRunning(api, "c");
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/containers/c/update",
        body: { RestartPolicy: { Name: "unless-stopped" } },
      },
    ]);
  });

  it("applies the limits: 256 MB without swap, half a CPU, 256 pids, not privileged", () => {
    const host = containerConfig(spec).HostConfig;
    expect(host).toMatchObject({
      NetworkMode: "liman-apps",
      RestartPolicy: { Name: "no" },
      Memory: 256 * 1024 * 1024,
      MemorySwap: 256 * 1024 * 1024,
      NanoCpus: 500_000_000,
      PidsLimit: APP_PIDS_LIMIT,
      Privileged: false,
      SecurityOpt: ["no-new-privileges"],
    });
    expect(APP_PIDS_LIMIT).toBe(256);
  });

  it("drops every capability but a short list; NET_RAW (ARP spoofing) is not on it", () => {
    const host = containerConfig(spec).HostConfig;
    expect(host.CapDrop).toEqual(["ALL"]);
    expect(host.CapAdd).toEqual([
      "CHOWN",
      "DAC_OVERRIDE",
      "FOWNER",
      "SETGID",
      "SETUID",
      "NET_BIND_SERVICE",
    ]);
    expect(host.CapAdd).not.toContain("NET_RAW");
  });

  it("turns Traefik off for the container, whatever labels its image has", () => {
    // Given at create, so it wins over a `traefik.enable=true` LABEL in the image.
    expect(containerConfig(spec).Labels["traefik.enable"]).toBe("false");
  });

  it("passes the env as is (multi-line values too) and sets PORT itself", () => {
    const config = containerConfig(spec);
    expect(config.Env).toEqual(["DATABASE_URL=postgres://x", "PEM=line 1\nline 2", "PORT=8080"]);
    expect(config.Image).toBe(IMAGE);
    expect(config.Labels).toEqual({
      "traefik.enable": "false",
      "liman.app-id": APP,
      "liman.build-id": spec.buildId,
      "liman.deployment-id": DEPLOYMENT,
    });
  });
});

describe("Docker API calls", () => {
  it("pulls an image by digest only when the daemon does not have it", async () => {
    const present = scripted(() => json(200, {}));
    await ensureImage(present.api, IMAGE);
    expect(present.calls).toHaveLength(1);

    const missing = scripted((method) =>
      method === "GET" ? json(404, { message: "No such image" }) : json(200, { status: "ok" }),
    );
    await ensureImage(missing.api, IMAGE);
    const pull = missing.calls[1];
    expect(pull?.method).toBe("POST");
    const query = new URLSearchParams(pull?.path.split("?")[1]);
    expect(query.get("fromImage")).toBe(`localhost:5000/liman/app-${APP}`);
    expect(query.get("tag")).toBe(`sha256:${"a".repeat(64)}`);
  });

  it("reports a pull error the daemon sends inside its 200 progress stream", async () => {
    const { api } = scripted((method) =>
      method === "GET"
        ? json(404, {})
        : {
            status: 200,
            body: Buffer.from('{"status":"Pulling"}\n{"error":"manifest unknown"}\n'),
          },
    );
    await expect(ensureImage(api, IMAGE)).rejects.toThrow("manifest unknown");
  });

  it("replaces a leftover container with the same name, then starts it", async () => {
    let creates = 0;
    const { api, calls } = scripted((method, path) => {
      if (path.startsWith("/containers/create")) {
        creates += 1;
        return creates === 1 ? json(409, { message: "Conflict" }) : json(201, { Id: "abc" });
      }
      return { status: 204, body: Buffer.alloc(0) };
    });
    const name = await startAppContainer(api, spec);
    expect(name).toBe(containerName(APP, DEPLOYMENT));
    expect(calls.map((c) => `${c.method} ${c.path.split("?")[0] ?? ""}`)).toEqual([
      "POST /containers/create",
      `DELETE /containers/${name}`,
      "POST /containers/create",
      `POST /containers/${name}/start`,
    ]);
  });

  it("turns a failed create into a DockerApiError with the daemon's message", async () => {
    const { api } = scripted(() => json(400, { message: "invalid reference format" }));
    const error = await startAppContainer(api, spec).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DockerApiError);
    expect((error as DockerApiError).message).toBe("invalid reference format");
  });

  it("reads a container's state; an early exit counts as exited even while restarting", async () => {
    const states = [
      {
        State: {
          Status: "running",
          Running: true,
          Restarting: false,
          ExitCode: 0,
          OOMKilled: false,
        },
        RestartCount: 0,
      },
      {
        State: {
          Status: "restarting",
          Running: true,
          Restarting: true,
          ExitCode: 1,
          OOMKilled: false,
        },
        RestartCount: 1,
      },
      {
        State: {
          Status: "exited",
          Running: false,
          Restarting: false,
          ExitCode: 137,
          OOMKilled: true,
        },
        RestartCount: 0,
      },
    ];
    let i = 0;
    const { api } = scripted(() => json(200, states[i++]));
    expect(await inspectContainer(api, "c")).toMatchObject({ running: true, exited: false });
    expect(await inspectContainer(api, "c")).toMatchObject({
      running: false,
      exited: true,
      exitCode: 1,
    });
    expect(await inspectContainer(api, "c")).toMatchObject({ exited: true, oomKilled: true });

    const gone = scripted(() => json(404, { message: "No such container" }));
    expect(await inspectContainer(gone.api, "c")).toBeNull();
  });

  it("lists only Liman's app containers", async () => {
    const { api, calls } = scripted(() =>
      json(200, [
        {
          Names: [`/${containerName(APP, DEPLOYMENT)}`],
          Labels: { "liman.app-id": APP, "liman.deployment-id": DEPLOYMENT },
          State: "running",
        },
        // An image label leaks into any container run from it; no deployment label: skipped.
        { Names: ["/something-else"], Labels: { "liman.app-id": APP }, State: "running" },
      ]),
    );
    expect(await listAppContainers(api, APP)).toEqual([
      { name: containerName(APP, DEPLOYMENT), appId: APP, deploymentId: DEPLOYMENT, running: true },
    ]);
    expect(decodeURIComponent(calls[0]?.path ?? "")).toContain(`"liman.app-id=${APP}"`);
  });
});

describe("container logs", () => {
  /** One multiplexed frame: stream type, 3 zero bytes, big-endian length, payload. */
  const frame = (type: 1 | 2, text: string) => {
    const payload = Buffer.from(text);
    const header = Buffer.alloc(8);
    header[0] = type;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };

  it("splits stdout and stderr frames", () => {
    expect(demuxLogs(Buffer.concat([frame(1, "out\n"), frame(2, "err\n")]))).toEqual([
      { stream: "stdout", text: "out\n" },
      { stream: "stderr", text: "err\n" },
    ]);
  });

  it("returns the last lines, oldest first", async () => {
    const body = Buffer.concat([frame(1, "one\ntwo\r\n"), frame(2, "boom\n")]);
    const { api, calls } = scripted(() => ({ status: 200, body }));
    expect(await containerLogTail(api, "c", 2)).toEqual([
      { stream: "stdout", line: "two" },
      { stream: "stderr", line: "boom" },
    ]);
    expect(calls[0]?.path).toContain("tail=2");
  });
});

describe("dockerEndpoint", () => {
  it("follows DOCKER_HOST like the docker CLI", () => {
    expect(dockerEndpoint("unix:///run/docker.sock")).toEqual({ socketPath: "/run/docker.sock" });
    expect(dockerEndpoint("tcp://10.0.0.2:2376")).toEqual({ host: "10.0.0.2", port: 2376 });
    expect(dockerEndpoint("npipe:////./pipe/docker_engine")).toEqual({
      socketPath: "\\\\.\\pipe\\docker_engine",
    });
    expect(() => dockerEndpoint("ssh://host")).toThrow();
  });
});
