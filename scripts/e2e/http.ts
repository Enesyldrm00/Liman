import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import http from "node:http";
import https from "node:https";

// A small HTTP client for the e2e script. Node's fetch cannot be used as is: on Windows the
// system resolver does not know `*.localhost` (browsers resolve it themselves), and fetch
// does not let us set the Host header to work around that. node:http takes a custom
// `lookup`, so the URL keeps its real host name (and Host header) and only the address
// lookup changes.

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface HttpRequest {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Abort after this many milliseconds. */
  timeoutMs?: number;
}

/** True for `localhost` and any name under it (RFC 6761: always the loopback address). */
export function isLocalhostName(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/\.$/, "");
  return name === "localhost" || name.endsWith(".localhost");
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/** `dns.lookup` that answers `*.localhost` with 127.0.0.1 and asks the system otherwise. */
export function localhostAwareLookup(
  hostname: string,
  options: LookupOptions,
  callback: LookupCallback,
): void {
  if (isLocalhostName(hostname)) {
    if (options.all === true) {
      callback(null, [{ address: "127.0.0.1", family: 4 }]);
    } else {
      callback(null, "127.0.0.1", 4);
    }
    return;
  }
  dnsLookup(hostname, options, callback);
}

export function request(url: string | URL, options: HttpRequest = {}): Promise<HttpResponse> {
  const target = typeof url === "string" ? new URL(url) : url;
  const client = target.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(
      target,
      {
        method: options.method ?? "GET",
        headers: options.headers,
        lookup: localhostAwareLookup,
        timeout: options.timeoutMs ?? 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${req.method} ${target.origin} timed out`)));
    req.on("error", reject);
    req.end(options.body);
  });
}
