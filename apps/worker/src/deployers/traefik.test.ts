/** Traefik route files and the wait for Traefik to load them (ROADMAP 1.5, ADR-0008). */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  listRouteApps,
  readRoute,
  removeRoute,
  restoreRoute,
  routeFile,
  routeFileName,
  routeUpstream,
  upstreamUrl,
  waitForRoute,
  writeRoute,
} from "./traefik.js";

const APP = "0b1e9f3a-6a51-4f7e-9d43-3f2c7f6f1a01";
const dir = mkdtempSync(join(tmpdir(), "liman-traefik-test-"));
const never = () => new AbortController().signal;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("route files", () => {
  it("routes the app's host to the one deployment behind it", () => {
    const content = routeFile(APP, "sample.localhost", upstreamUrl("d-abc", 3000));
    expect(content).toContain(`"app-${APP}":`);
    expect(content).toContain('rule: "Host(`sample.localhost`)"');
    expect(content).toContain('entryPoints: ["web"]');
    expect(content).toContain('- url: "http://d-abc:3000"');
  });

  it("writes atomically, leaves no temporary file and reads back what it wrote", async () => {
    expect(await readRoute(dir, APP)).toBeNull();
    await writeRoute(dir, APP, "first\n");
    await writeRoute(dir, APP, "second\n");
    expect(await readRoute(dir, APP)).toBe("second\n");
    expect(readdirSync(dir)).toEqual([routeFileName(APP)]);
    expect(await listRouteApps(dir)).toEqual([APP]);

    await removeRoute(dir, APP);
    await removeRoute(dir, APP); // already gone is fine
    expect(await listRouteApps(dir)).toEqual([]);
  });

  it("reads the upstream back from a route file", () => {
    const content = routeFile(APP, "sample.localhost", upstreamUrl("d-abc", 3000));
    expect(routeUpstream(content)).toBe("http://d-abc:3000");
    expect(routeUpstream("http: {}\n")).toBeNull();
  });

  it("lists only Liman's app files", async () => {
    writeFileSync(join(dir, "middlewares.yml"), "");
    writeFileSync(join(dir, `.app-${APP}.yml.0011.tmp`), "");
    expect(await listRouteApps(dir)).toEqual([]);
  });
});

describe("waitForRoute", () => {
  let server: Server;
  let apiUrl: string;
  /** What the fake Traefik API reports as the service's server URL; null → 404. */
  let current: string | null = null;
  const asked: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      asked.push(req.url ?? "");
      if (current === null) {
        res.writeHead(404).end("{}");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ loadBalancer: { servers: [{ url: current }] } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterAll(() => {
    server.close();
  });

  it("waits until Traefik serves the new upstream", async () => {
    current = null;
    setTimeout(() => {
      current = "http://d-old:3000";
    }, 100);
    setTimeout(() => {
      current = "http://d-new:3000";
    }, 400);
    const loaded = await waitForRoute({
      apiUrl,
      appId: APP,
      upstream: "http://d-new:3000",
      signal: never(),
      timeoutMs: 3_000,
    });
    expect(loaded).toBe(true);
    expect(asked.at(-1)).toBe(`/api/http/services/app-${APP}@file`);
  });

  it("gives up after its timeout", async () => {
    current = "http://d-old:3000";
    expect(
      await waitForRoute({
        apiUrl,
        appId: APP,
        upstream: "http://d-new:3000",
        signal: never(),
        timeoutMs: 300,
      }),
    ).toBe(false);
  });

  it("puts the previous route back and waits until Traefik serves it (1.5 review)", async () => {
    const previous = routeFile(APP, "sample.localhost", "http://d-old:3000");
    await writeRoute(dir, APP, routeFile(APP, "sample.localhost", "http://d-new:3000"));
    current = "http://d-new:3000";
    let restoredAt = 0;
    setTimeout(() => {
      restoredAt = Date.now();
      current = "http://d-old:3000";
    }, 300);
    expect(await restoreRoute({ dir, appId: APP, previous, apiUrl, timeoutMs: 3_000 })).toBe(true);
    // It returned only once Traefik reported the old upstream, not right after the write.
    expect(restoredAt).toBeGreaterThan(0);
    expect(await readRoute(dir, APP)).toBe(previous);
    await removeRoute(dir, APP);
  });

  it("reports false when Traefik does not confirm the restored route in time", async () => {
    current = "http://d-new:3000";
    const previous = routeFile(APP, "sample.localhost", "http://d-old:3000");
    expect(await restoreRoute({ dir, appId: APP, previous, apiUrl, timeoutMs: 300 })).toBe(false);
    await removeRoute(dir, APP);
  });

  it("removes the route without waiting when the app had none before", async () => {
    await writeRoute(dir, APP, routeFile(APP, "sample.localhost", "http://d-new:3000"));
    const before = asked.length;
    expect(await restoreRoute({ dir, appId: APP, previous: null, apiUrl })).toBe(true);
    expect(await readRoute(dir, APP)).toBeNull();
    expect(asked.length).toBe(before);
  });
});
