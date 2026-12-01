/** The worker-side health check (ROADMAP 1.5) with a scripted probe and container. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AbortedError } from "../pipeline/errors.js";
import type { ContainerState } from "./containers.js";
import {
  HEALTHY_IN_A_ROW,
  fetchProbe,
  healthUrl,
  waitHealthy,
  type HealthProbe,
} from "./health.js";

const running: ContainerState = {
  running: true,
  exited: false,
  exitCode: 0,
  oomKilled: false,
  restartCount: 0,
};
const never = () => new AbortController().signal;

/** A probe answering the given statuses in order (an Error is thrown instead). */
function answers(...results: (number | Error)[]) {
  let i = 0;
  const probe: HealthProbe = () => {
    const next = results[Math.min(i++, results.length - 1)];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? 500);
  };
  return { probe, count: () => i };
}

function check(probe: HealthProbe, overrides: Partial<Parameters<typeof waitHealthy>[0]> = {}) {
  const lines: string[] = [];
  const result = waitHealthy({
    url: "http://d-x:3000/healthz",
    state: () => Promise.resolve(running),
    signal: never(),
    log: (_stream, line) => lines.push(line),
    timeoutMs: 1_000,
    intervalMs: 10,
    probe,
    ...overrides,
  });
  return { result, lines };
}

describe("healthUrl", () => {
  it("joins host, port and path", () => {
    expect(healthUrl("d-abc", 3000, "/healthz?full=1")).toBe("http://d-abc:3000/healthz?full=1");
    expect(healthUrl("d-abc", 80, "/")).toBe("http://d-abc/");
  });

  it("never lets the path change the host (//redis:6379, @, backslashes)", () => {
    expect(() => healthUrl("d-abc", 3000, "//redis:6379/")).toThrow();
    expect(() => healthUrl("d-abc", 3000, "healthz")).toThrow();
    // Still the container, whatever the path holds.
    expect(new URL(healthUrl("d-abc", 3000, "/@redis:6379")).hostname).toBe("d-abc");
    expect(new URL(healthUrl("d-abc", 3000, "/\\redis")).hostname).toBe("d-abc");
  });
});

describe("waitHealthy", () => {
  it("needs three healthy answers in a row; 2xx and 3xx count", async () => {
    const { probe, count } = answers(200, 301, 204);
    const { result, lines } = check(probe);
    expect(await result).toEqual({ healthy: true });
    expect(count()).toBe(HEALTHY_IN_A_ROW);
    expect(lines).toContain("Health check 3/3: HTTP 204");
  });

  it("starts counting again after a failure", async () => {
    const { probe, count } = answers(200, 200, 500, 200, 200, 200);
    expect(await check(probe).result).toEqual({ healthy: true });
    expect(count()).toBe(6);
  });

  it("gives up after the timeout and says what the last probe saw", async () => {
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    const { result, lines } = check(answers(refused).probe, { timeoutMs: 100 });
    expect(await result).toEqual({ healthy: false, reason: "timeout", last: "connection refused" });
    expect(lines).toContain("Health check: connection refused");
  });

  it("does not wait for a container that exited (or is restarting after a crash)", async () => {
    const exited = { ...running, running: false, exited: true, exitCode: 3 };
    const { probe, count } = answers(200);
    const states = [running, exited];
    const { result } = check(probe, { state: () => Promise.resolve(states.shift() ?? exited) });
    expect(await result).toEqual({ healthy: false, reason: "exited", state: exited });
    expect(count()).toBe(1);
  });

  it("stops at once on shutdown", async () => {
    const controller = new AbortController();
    const { result } = check(answers(500).probe, { signal: controller.signal, timeoutMs: 60_000 });
    setTimeout(() => {
      controller.abort("shutdown");
    }, 30);
    await expect(result).rejects.toBeInstanceOf(AbortedError);
  });
});

describe("fetchProbe", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/" }).end();
      } else if (req.url === "/slow") {
        setTimeout(() => res.end("late"), 500);
      } else {
        res.end("ok");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it("reports a redirect as its status without following it", async () => {
    expect(await fetchProbe(`${base}/redirect`, never())).toBe(302);
    expect(await fetchProbe(`${base}/`, never())).toBe(200);
  });

  it("times out a hanging app", async () => {
    await expect(fetchProbe(`${base}/slow`, AbortSignal.timeout(50))).rejects.toThrow();
  });
});
