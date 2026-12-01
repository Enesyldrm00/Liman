import type { LineSink } from "../logs/lines.js";
import { sleep, throwIfAborted } from "../pipeline/errors.js";
import type { ContainerState } from "./containers.js";

// The worker checks a new version's health itself (ROADMAP 1.5): it asks the container's
// `health_path` over the apps network every 2 seconds and needs 3 healthy answers in a row
// within 60 seconds. Traffic moves only after that.

export const HEALTH_INTERVAL_MS = 2_000;
export const HEALTHY_IN_A_ROW = 3;
/** One request may take at most this long; a hanging app counts as unhealthy. */
export const HEALTH_REQUEST_TIMEOUT_MS = 2_000;

/**
 * `http://<host>:<port><path>`. Built by joining strings, not with `new URL(path, base)`:
 * a path like `//redis:6379` would replace the host (1.1 security audit). The parsed result
 * is then checked to still point at the container. The app schema rejects such paths
 * already; this keeps the worker safe on its own.
 */
export function healthUrl(host: string, port: number, path: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("health path must start with a single /");
  }
  const url = new URL(`http://${host}:${String(port)}${path}`);
  const expectedPort = port === 80 ? "" : String(port);
  if (url.protocol !== "http:" || url.hostname !== host || url.port !== expectedPort) {
    throw new Error("health URL does not point at the container");
  }
  return url.toString();
}

/** Sends one probe; resolves with the status code. Redirects are not followed. */
export type HealthProbe = (url: string, signal: AbortSignal) => Promise<number>;

export const fetchProbe: HealthProbe = async (url, signal) => {
  // `manual`: a 3xx is an answer (200–399 counts as healthy), and following it could send
  // the worker anywhere the app points.
  const response = await fetch(url, { redirect: "manual", signal });
  await response.body?.cancel();
  return response.status;
};

export type HealthResult =
  | { readonly healthy: true }
  /** No 3 healthy answers in a row in time; `last` says what the last probe saw. */
  | { readonly healthy: false; readonly reason: "timeout"; readonly last: string }
  /** The container stopped (or restarted) while it was being checked. */
  | { readonly healthy: false; readonly reason: "exited"; readonly state: ContainerState };

export interface HealthCheckOptions {
  readonly url: string;
  /** Read before every probe: an exited container is not waited for (ROADMAP 1.5). */
  readonly state: () => Promise<ContainerState | null>;
  readonly signal: AbortSignal;
  readonly log: LineSink;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly probe?: HealthProbe;
}

/** Why a probe failed, in words for the build log; never the response body. */
function describeFailure(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "no answer in time";
    const code = (error.cause as { code?: unknown } | undefined)?.code;
    if (code === "ECONNREFUSED") return "connection refused";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "container not reachable yet";
    if (typeof code === "string") return code;
  }
  return "request failed";
}

export async function waitHealthy(options: HealthCheckOptions): Promise<HealthResult> {
  const interval = options.intervalMs ?? HEALTH_INTERVAL_MS;
  const probe = options.probe ?? fetchProbe;
  const deadline = Date.now() + options.timeoutMs;
  let inARow = 0;
  let last = "no probe ran";

  for (;;) {
    const state = await options.state();
    if (!state || state.exited) {
      return {
        healthy: false,
        reason: "exited",
        state: state ?? {
          running: false,
          exited: true,
          exitCode: -1,
          oomKilled: false,
          restartCount: 0,
        },
      };
    }

    const started = Date.now();
    try {
      const status = await probe(
        options.url,
        AbortSignal.any([
          options.signal,
          AbortSignal.timeout(options.requestTimeoutMs ?? HEALTH_REQUEST_TIMEOUT_MS),
        ]),
      );
      if (status >= 200 && status < 400) {
        inARow += 1;
        last = `HTTP ${String(status)}`;
        options.log(
          "system",
          `Health check ${String(inARow)}/${String(HEALTHY_IN_A_ROW)}: ${last}`,
        );
        if (inARow >= HEALTHY_IN_A_ROW) return { healthy: true };
      } else {
        inARow = 0;
        last = `HTTP ${String(status)}`;
        options.log("system", `Health check: ${last}`);
      }
    } catch (error) {
      throwIfAborted(options.signal);
      inARow = 0;
      last = describeFailure(error);
      options.log("system", `Health check: ${last}`);
    }

    const wait = Math.max(0, interval - (Date.now() - started));
    if (Date.now() + wait > deadline) {
      return { healthy: false, reason: "timeout", last };
    }
    await sleep(wait, options.signal);
  }
}
