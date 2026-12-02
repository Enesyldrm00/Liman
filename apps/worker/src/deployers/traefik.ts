import { randomBytes } from "node:crypto";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sleep } from "../pipeline/errors.js";

// Traffic switch for Phase 1 (ROADMAP 1.5, ADR-0008): every app has one file in Traefik's
// dynamic directory naming its router (Host rule) and the one container behind it. A deploy
// replaces the file atomically; Traefik's file provider watches the directory and reloads.

const FILE_PATTERN = /^app-([0-9a-f-]{36})\.yml$/;

export const routeFileName = (appId: string) => `app-${appId}.yml`;
/** Router and service name; Traefik's API calls it `app-<id>@file`. */
export const routeName = (appId: string) => `app-${appId}`;

/**
 * The file's content. Every value is written as a JSON string, which is valid YAML, so no
 * value can break out of its field. The values are Liman's own (subdomain and base domain
 * are validated, the upstream is an alias and a port) but quoting costs nothing.
 */
export function routeFile(appId: string, host: string, upstream: string): string {
  const name = JSON.stringify(routeName(appId));
  return [
    "# Written by the Liman worker; replaced on every deploy (ADR-0008).",
    "http:",
    "  routers:",
    `    ${name}:`,
    `      rule: ${JSON.stringify(`Host(\`${host}\`)`)}`,
    '      entryPoints: ["web"]',
    `      service: ${name}`,
    "  services:",
    `    ${name}:`,
    "      loadBalancer:",
    "        servers:",
    `          - url: ${JSON.stringify(upstream)}`,
    "",
  ].join("\n");
}

/** `http://<alias>:<port>`: what Traefik sends the app's traffic to. */
export const upstreamUrl = (host: string, port: number) => `http://${host}:${String(port)}`;

/** The app's current file, or null when it has none. */
export async function readRoute(dir: string, appId: string): Promise<string | null> {
  try {
    return await readFile(join(dir, routeFileName(appId)), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Writes the file atomically: a temporary file in the same directory, then a rename, which
 * replaces the old file in one step. Traefik never reads half a file. The temporary name
 * does not end in `.yml`, so the file provider ignores it.
 */
export async function writeRoute(dir: string, appId: string, content: string): Promise<void> {
  const tmp = join(dir, `.${routeFileName(appId)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tmp, content, { mode: 0o644 });
    await rename(tmp, join(dir, routeFileName(appId)));
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function removeRoute(dir: string, appId: string): Promise<void> {
  await rm(join(dir, routeFileName(appId)), { force: true });
}

/** Apps that have a file. */
export async function listRouteApps(dir: string): Promise<string[]> {
  const names = await readdir(dir);
  return names.flatMap((name) => FILE_PATTERN.exec(name)?.[1] ?? []);
}

/** ROADMAP 1.5: Traefik gets a short while to load the new file. */
export const ROUTE_WAIT_MS = 10_000;
const ROUTE_POLL_MS = 200;

/**
 * Waits until Traefik serves the app's service with `upstream`, asking its API
 * (`/api/http/services/app-<id>@file`). Polling is exact where a fixed sleep would be too
 * short on a busy host or needlessly long on an idle one. False after `timeoutMs`.
 */
export async function waitForRoute(options: {
  apiUrl: string;
  appId: string;
  upstream: string;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<boolean> {
  const url = `${options.apiUrl.replace(/\/$/, "")}/api/http/services/${routeName(options.appId)}@file`;
  const deadline = Date.now() + (options.timeoutMs ?? ROUTE_WAIT_MS);
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(2_000)]),
      });
      if (response.ok) {
        const service = (await response.json()) as {
          loadBalancer?: { servers?: { url?: string }[] };
        };
        const servers = service.loadBalancer?.servers ?? [];
        if (servers.length === 1 && servers[0]?.url === options.upstream) return true;
      } else {
        await response.body?.cancel();
      }
    } catch {
      // Not loaded yet, or Traefik is restarting; ask again.
    }
    await sleep(ROUTE_POLL_MS, options.signal);
  }
  return false;
}

/** The upstream a route file sends traffic to; null when the file has none. */
export function routeUpstream(content: string): string | null {
  const match = /^\s*- url: (".*")\s*$/m.exec(content);
  if (!match?.[1]) return null;
  try {
    const value: unknown = JSON.parse(match[1]);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Puts the app's previous route back after a deploy that did not stick, then waits until
 * Traefik serves it again. Only after that may the new container go: removed earlier, it
 * would answer 502 until Traefik reloads the file (1.5 review). The wait has its own
 * timeout and ignores shutdown, which is often why a deploy is reverted. False when
 * Traefik did not confirm in time; the caller removes the container anyway.
 */
export async function restoreRoute(options: {
  dir: string;
  appId: string;
  /** The route file as it was before the deploy; null when the app had none. */
  previous: string | null;
  apiUrl: string | null;
  timeoutMs?: number;
}): Promise<boolean> {
  if (options.previous === null) {
    // Nothing was live before: there is no old version to wait for.
    await removeRoute(options.dir, options.appId);
    return true;
  }
  await writeRoute(options.dir, options.appId, options.previous);
  const upstream = routeUpstream(options.previous);
  if (options.apiUrl === null || upstream === null) return true;
  return waitForRoute({
    apiUrl: options.apiUrl,
    appId: options.appId,
    upstream,
    signal: new AbortController().signal,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}
