import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { pushPayload, sendPush, signPayload } from "./webhook.js";

const target = { repoId: 101, installationId: 202, branch: "e2e" };
const sha = "a".repeat(40);

describe("signPayload", () => {
  it("matches GitHub's documented example", () => {
    // "Validating webhook deliveries" in GitHub's docs; the API's tests use it too.
    expect(signPayload("It's a Secret to Everybody", Buffer.from("Hello, World!"))).toBe(
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
    );
  });
});

describe("pushPayload", () => {
  it("has the fields the API reads, for the app's branch", () => {
    expect(JSON.parse(pushPayload(target, sha, "msg"))).toMatchObject({
      ref: "refs/heads/e2e",
      after: sha,
      deleted: false,
      repository: { id: 101 },
      installation: { id: 202 },
      head_commit: { message: "msg", author: { name: "liman-e2e" } },
    });
  });
});

describe("sendPush", () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  it("signs exactly the bytes it sends, with a fresh delivery ID each time", async () => {
    const seen: { headers: IncomingMessage["headers"]; body: Buffer }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(200).end('{"status":"queued"}');
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    close = () => server.close();
    const { port } = server.address() as AddressInfo;
    const options = {
      webhookUrl: `http://liman.localhost:${String(port)}/api/webhooks/github`,
      secret: "secret-of-at-least-20-chars",
      target,
      commitSha: sha,
      message: "liman-e2e: good",
    };

    const first = await sendPush(options);
    const second = await sendPush(options);

    expect(first.status).toBe(200);
    expect(seen).toHaveLength(2);
    const [a, b] = seen;
    expect(a?.headers["x-github-event"]).toBe("push");
    expect(a?.headers.host).toBe(`liman.localhost:${String(port)}`);
    expect(a?.headers["x-hub-signature-256"]).toBe(
      signPayload(options.secret, a?.body ?? Buffer.alloc(0)),
    );
    expect(a?.headers["x-github-delivery"]).toBe(first.deliveryId);
    expect(b?.headers["x-github-delivery"]).toBe(second.deliveryId);
    expect(first.deliveryId).not.toBe(second.deliveryId);
  });
});
