import { request as httpRequest, type IncomingMessage } from "node:http";

// A minimal client for the Docker Engine API over the daemon's socket (ADR-0008). The
// deployer uses it instead of the docker CLI: an app's env goes to the daemon in a JSON
// body, never on a command line (visible in `ps`) or in the CLI's own environment (where a
// key such as DOCKER_HOST or PATH would change what the CLI does), and multi-line values
// work, which `--env-file` cannot carry.

/** Where the daemon listens, from `DOCKER_HOST` like the docker CLI. */
export type DockerEndpoint =
  { readonly socketPath: string } | { readonly host: string; readonly port: number };

export function dockerEndpoint(dockerHost = process.env.DOCKER_HOST): DockerEndpoint {
  if (!dockerHost) {
    return {
      socketPath: process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock",
    };
  }
  if (dockerHost.startsWith("unix://")) return { socketPath: dockerHost.slice("unix://".length) };
  if (dockerHost.startsWith("npipe://")) {
    return { socketPath: dockerHost.slice("npipe://".length).replace(/\//g, "\\") };
  }
  if (dockerHost.startsWith("tcp://")) {
    const url = new URL(dockerHost.replace(/^tcp:/, "http:"));
    return { host: url.hostname, port: Number(url.port || "2375") };
  }
  throw new Error("DOCKER_HOST must start with unix://, npipe:// or tcp://");
}

/** A non-2xx answer. `message` is the daemon's own text (e.g. "No such container"). */
export class DockerApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DockerApiError";
    this.status = status;
  }
}

export interface DockerResponse {
  readonly status: number;
  readonly body: Buffer;
}

export interface DockerApi {
  /**
   * One request. Resolves for every status code; `json` and `call` below turn non-2xx into
   * {@link DockerApiError}. `timeoutMs` bounds the whole request (a `stop` waits for the
   * container's grace period).
   */
  raw(
    method: string,
    path: string,
    options?: { body?: unknown; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<DockerResponse>;
}

export const DEFAULT_DOCKER_TIMEOUT_MS = 30_000;

export function createDockerApi(endpoint: DockerEndpoint = dockerEndpoint()): DockerApi {
  return {
    raw(method, path, options = {}) {
      const payload =
        options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
      return new Promise<DockerResponse>((resolve, reject) => {
        const req = httpRequest(
          {
            ...endpoint,
            method,
            path,
            headers: {
              host: "docker",
              ...(payload
                ? { "content-type": "application/json", "content-length": payload.length }
                : {}),
            },
            timeout: options.timeoutMs ?? DEFAULT_DOCKER_TIMEOUT_MS,
            ...(options.signal ? { signal: options.signal } : {}),
          },
          (res: IncomingMessage) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
            });
            res.on("error", reject);
          },
        );
        req.on("timeout", () => {
          req.destroy(new Error(`docker ${method} ${path.split("?")[0] ?? ""} timed out`));
        });
        req.on("error", reject);
        req.end(payload);
      });
    },
  };
}

/** The daemon's error text: `{"message": "..."}`, or the raw body. */
function errorMessage(response: DockerResponse): string {
  const text = response.body.toString("utf8");
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // Not JSON.
  }
  return text.trim() || `HTTP ${String(response.status)}`;
}

/** A request whose 2xx body is JSON. */
export async function dockerJson<T>(
  api: DockerApi,
  method: string,
  path: string,
  options?: Parameters<DockerApi["raw"]>[2],
): Promise<T> {
  const response = await api.raw(method, path, options);
  if (response.status < 200 || response.status >= 300) {
    throw new DockerApiError(response.status, errorMessage(response));
  }
  return JSON.parse(response.body.toString("utf8") || "null") as T;
}

/**
 * A request whose body does not matter. Statuses in `ok` count as success besides 2xx,
 * e.g. 304 ("already started") or 404 ("already gone") for idempotent calls.
 */
export async function dockerCall(
  api: DockerApi,
  method: string,
  path: string,
  options: Parameters<DockerApi["raw"]>[2] & { ok?: readonly number[] } = {},
): Promise<DockerResponse> {
  const response = await api.raw(method, path, options);
  const success =
    (response.status >= 200 && response.status < 300) ||
    (options.ok ?? []).includes(response.status);
  if (!success) {
    throw new DockerApiError(response.status, errorMessage(response));
  }
  return response;
}

/**
 * Splits `GET /containers/{id}/logs` output. Without a TTY the daemon multiplexes stdout
 * and stderr: every frame is an 8-byte header (stream type, 3 zero bytes, big-endian
 * length) followed by the payload.
 */
export function demuxLogs(body: Buffer): { stream: "stdout" | "stderr"; text: string }[] {
  const frames: { stream: "stdout" | "stderr"; text: string }[] = [];
  let offset = 0;
  while (offset + 8 <= body.length) {
    const type = body[offset];
    const size = body.readUInt32BE(offset + 4);
    const end = Math.min(offset + 8 + size, body.length);
    frames.push({
      stream: type === 2 ? "stderr" : "stdout",
      text: body.subarray(offset + 8, end).toString("utf8"),
    });
    offset = end;
  }
  return frames;
}
