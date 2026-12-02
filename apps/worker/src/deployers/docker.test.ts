/**
 * DockerDeployer against the real Docker daemon (ROADMAP 1.5): a registry container, small
 * busybox images and a network of their own. The test process probes containers by IP,
 * which only works where the host routes to Docker's bridge networks: Linux (CI). Traefik
 * is not started; the route file is checked on disk.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import {
  GenericContainer,
  Network,
  Wait,
  type StartedNetwork,
  type StartedTestContainer,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StepError } from "../pipeline/errors.js";
import { containerName, listAppContainers } from "./containers.js";
import type { DeploySpec } from "./deployer.js";
import { createDockerApi, dockerJson } from "./docker-api.js";
import { createDockerDeployer } from "./docker.js";
import { readRoute, routeFileName } from "./traefik.js";

const linux = process.platform === "linux";
const APP = "0b1e9f3a-6a51-4f7e-9d43-3f2c7f6f1a99";
const BUSYBOX = "busybox:1.37.0";
const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const api = createDockerApi();
const root = mkdtempSync(join(tmpdir(), "liman-deployer-test-"));
const dynamicDir = join(root, "dynamic");
let registry: StartedTestContainer;
let network: StartedNetwork;
const images: Record<"good" | "badHealth" | "crash", string> = {
  good: "",
  badHealth: "",
  crash: "",
};

/** Builds `dockerfile`, pushes it, removes the local copy and returns the digest ref. */
function image(name: string, dockerfile: string): string {
  const context = join(root, name);
  execFileSync("mkdir", ["-p", context]);
  writeFileSync(join(context, "Dockerfile"), dockerfile);
  const repo = `localhost:${String(registry.getMappedPort(5000))}/liman/app-${APP}`;
  const tag = `${repo}:${name}`;
  docker("build", "--quiet", "--tag", tag, context);
  docker("push", "--quiet", tag);
  const ref = docker("image", "inspect", "--format", "{{index .RepoDigests 0}}", tag);
  docker("image", "rm", tag);
  return ref;
}

beforeAll(async () => {
  if (!linux) return;
  execFileSync("mkdir", ["-p", dynamicDir]);
  registry = await new GenericContainer("registry:3.1.1")
    .withExposedPorts(5000)
    .withWaitStrategy(Wait.forHttp("/v2/", 5000))
    .start();
  network = await new Network().start();
  const server = `RUN mkdir /www && echo ok > /www/healthz\nCMD ["sh", "-c", "echo listening on $PORT; exec httpd -f -p $PORT -h /www"]\n`;
  images.good = image("good", `FROM ${BUSYBOX}\n${server}`);
  images.badHealth = image(
    "bad-health",
    `FROM ${BUSYBOX}\nRUN mkdir /www\nCMD ["sh", "-c", "exec httpd -f -p $PORT -h /www"]\n`,
  );
  images.crash = image(
    "crash",
    `FROM ${BUSYBOX}\nCMD ["sh", "-c", "echo booting; echo \\"fatal: token=$API_TOKEN\\" >&2; exit 3"]\n`,
  );
}, 300_000);

afterAll(async () => {
  if (!linux) return;
  for (const container of await listAppContainers(api, APP)) {
    docker("rm", "--force", container.name);
  }
  await network.stop();
  await registry.stop();
  rmSync(root, { recursive: true, force: true });
});

function deployer() {
  return createDockerDeployer({
    logger: pino({ level: "silent" }),
    dynamicDir,
    baseDomain: "localhost",
    traefikApiUrl: null,
    memoryMb: 64,
    cpus: 0.5,
    healthTimeoutMs: 8_000,
    healthIntervalMs: 200,
    network: network.getName(),
    // The test runs outside the network: probe the container's IP on it. An exited
    // container has none; the state check stops the health check before any probe then.
    healthTarget: async (deploymentId, port) => {
      const info = await dockerJson<{
        NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
      }>(api, "GET", `/containers/${containerName(APP, deploymentId)}/json`);
      return {
        host: info.NetworkSettings.Networks[network.getName()]?.IPAddress || "127.0.0.1",
        port,
      };
    },
  });
}

let n = 0;
function spec(imageRef: string, env: Record<string, string> = {}): DeploySpec {
  n += 1;
  return {
    appId: APP,
    buildId: `b0000000-0000-4000-8000-00000000000${String(n)}`,
    deploymentId: `d0000000-0000-4000-8000-00000000000${String(n)}`,
    imageRef,
    subdomain: "sample",
    port: 8080,
    healthPath: "/healthz",
    env,
  };
}

function hooks() {
  const lines: string[] = [];
  return {
    value: {
      signal: new AbortController().signal,
      log: (_s: string, line: string) => lines.push(line),
    },
    lines,
  };
}

describe.skipIf(!linux)("DockerDeployer (real daemon)", () => {
  it("starts a healthy version with limits and env, switches the route, then retires the old one", async () => {
    const first = spec(images.good, { GREETING: "hello\nworld" });
    const h = hooks();
    const switched = await deployer().deploy(first, h.value);
    await switched.retireOld();
    expect(h.lines).toContain("Health check 3/3: HTTP 200");

    const info = await dockerJson<{
      Config: { Env: string[] };
      HostConfig: {
        Memory: number;
        NanoCpus: number;
        PidsLimit: number;
        Privileged: boolean;
        RestartPolicy: { Name: string };
      };
    }>(api, "GET", `/containers/${containerName(APP, first.deploymentId)}/json`);
    expect(info.Config.Env).toEqual(expect.arrayContaining(["GREETING=hello\nworld", "PORT=8080"]));
    expect(info.HostConfig).toMatchObject({
      Memory: 64 * 1024 * 1024,
      NanoCpus: 500_000_000,
      PidsLimit: 256,
      Privileged: false,
      RestartPolicy: { Name: "unless-stopped" },
    });
    expect(await readRoute(dynamicDir, APP)).toContain(`http://d-${first.deploymentId}:8080`);

    const second = spec(images.good);
    const next = await deployer().deploy(second, hooks().value);
    // Until the database has recorded the new one, both run.
    expect((await listAppContainers(api, APP)).map((c) => c.deploymentId).sort()).toEqual(
      [first.deploymentId, second.deploymentId].sort(),
    );
    await next.retireOld();
    expect((await listAppContainers(api, APP)).map((c) => c.deploymentId)).toEqual([
      second.deploymentId,
    ]);
    expect(await readRoute(dynamicDir, APP)).toContain(`http://d-${second.deploymentId}:8080`);
  }, 120_000);

  it("keeps the old version when the health check fails, and removes the new container", async () => {
    const before = await readRoute(dynamicDir, APP);
    const running = (await listAppContainers(api, APP)).map((c) => c.name);
    const bad = spec(images.badHealth);

    const error = await deployer()
      .deploy(bad, hooks().value)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StepError);
    expect((error as Error).message).toMatch(/Health check failed: .* \(last: HTTP 404\)/);
    expect(await readRoute(dynamicDir, APP)).toBe(before);
    expect((await listAppContainers(api, APP)).map((c) => c.name)).toEqual(running);
  }, 60_000);

  it("does not wait for a crashing container: exit code and its last lines, masked", async () => {
    const crash = spec(images.crash, { API_TOKEN: "tok-secret-123456" });
    const h = hooks();
    const started = Date.now();

    const error = await deployer()
      .deploy(crash, h.value)
      .catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(error).toBeInstanceOf(StepError);
    const message = (error as Error).message;
    expect(message).toContain("exited with code 3");
    expect(message).toContain("fatal: token=****");
    expect(message).not.toContain("tok-secret-123456");
    expect(h.lines.filter((line) => line === "booting")).toHaveLength(1);
    expect((await listAppContainers(api, APP)).map((c) => c.deploymentId)).not.toContain(
      crash.deploymentId,
    );
  }, 60_000);

  it("reverts: the previous route comes back and the new container goes", async () => {
    const before = await readRoute(dynamicDir, APP);
    const extra = spec(images.good);
    const switched = await deployer().deploy(extra, hooks().value);
    expect(await readRoute(dynamicDir, APP)).toContain(extra.deploymentId);
    await switched.revert();
    expect(await readRoute(dynamicDir, APP)).toBe(before);
    expect((await listAppContainers(api, APP)).map((c) => c.deploymentId)).not.toContain(
      extra.deploymentId,
    );
  }, 60_000);

  it("reconciles: restarts a missing live container and removes the rest; cleanup removes all", async () => {
    const d = deployer();
    const [live] = await listAppContainers(api, APP);
    if (!live) throw new Error("no live container");
    docker("rm", "--force", live.name);
    const orphan = spec(images.good);
    await d.deploy(orphan, hooks().value); // never recorded: an orphan

    const report = await d.reconcile(
      [APP],
      [
        {
          appId: APP,
          buildId: "b0000000-0000-4000-8000-000000000099",
          deploymentId: live.deploymentId,
          imageRef: images.good,
          subdomain: "sample",
          port: 8080,
          env: {},
        },
      ],
    );
    expect(report.restarted).toEqual([live.deploymentId]);
    expect(report.removed).toEqual([containerName(APP, orphan.deploymentId)]);
    expect(await readRoute(dynamicDir, APP)).toContain(live.deploymentId);
    expect(await d.appsWithResources()).toContain(APP);

    await d.removeApp(APP);
    expect(await listAppContainers(api, APP)).toEqual([]);
    expect(readdirSync(dynamicDir)).not.toContain(routeFileName(APP));
  }, 60_000);
});
