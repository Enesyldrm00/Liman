import { createHmac, randomUUID } from "node:crypto";
import { request } from "./http.js";

// Signed fake push deliveries (ROADMAP section 14): the e2e script must not depend on a
// real push reaching GitHub and smee, so it signs the payload itself with the App's
// webhook secret, exactly as GitHub would. The API cannot tell the difference, which is
// the point: everything after the signature check runs as in production.

export interface PushTarget {
  /** GitHub's numeric repository ID. */
  repoId: number;
  /** GitHub's numeric installation ID. */
  installationId: number;
  branch: string;
}

/** The parts of a GitHub `push` payload Liman reads (apps/api/src/webhooks/events.ts). */
export function pushPayload(target: PushTarget, commitSha: string, message: string): string {
  return JSON.stringify({
    ref: `refs/heads/${target.branch}`,
    before: "0".repeat(40),
    after: commitSha,
    deleted: false,
    created: false,
    forced: false,
    repository: { id: target.repoId },
    installation: { id: target.installationId },
    head_commit: { id: commitSha, message, author: { name: "liman-e2e" } },
  });
}

/** `X-Hub-Signature-256`: HMAC-SHA256 of the exact bytes sent. */
export function signPayload(secret: string, body: Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface Delivery {
  deliveryId: string;
  status: number;
  body: string;
}

/** POSTs one signed `push` delivery with a fresh delivery ID. */
export async function sendPush(options: {
  webhookUrl: string;
  secret: string;
  target: PushTarget;
  commitSha: string;
  message: string;
}): Promise<Delivery> {
  const body = Buffer.from(pushPayload(options.target, options.commitSha, options.message), "utf8");
  const deliveryId = randomUUID();
  const res = await request(options.webhookUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signPayload(options.secret, body),
      "user-agent": "liman-e2e",
    },
    body,
  });
  return { deliveryId, status: res.status, body: res.body };
}
