import type { Database } from "@liman/db";
import { BUILD_CANCEL_TTL_SECONDS, buildCancelKey } from "@liman/shared";
import express, { Router, type Request, type Response } from "express";
import type { Redis } from "ioredis";
import type { Config } from "../config/index.js";
import type { PipelineQueue } from "../queue.js";
import { sendError } from "../routes/helpers.js";
import { safeError } from "../safe-error.js";
import {
  deliveryIdSchema,
  eventNameSchema,
  installationEventSchema,
  pushEventSchema,
} from "./events.js";
import { handleInstallationEvent } from "./installations.js";
import { handlePush } from "./push.js";
import { looksLikeSignature, verifySignature } from "./signature.js";

export interface WebhookRouteDeps {
  config: Config;
  db: Database;
  redis: Redis;
  pipeline: PipelineQueue;
}

/** GitHub sends at most 25 MB per delivery and drops larger payloads itself. */
export const WEBHOOK_BODY_LIMIT = "25mb";

/**
 * `POST /api/webhooks/github` (ROADMAP 1.2). Mounted before the Origin check and the
 * session middleware: GitHub sends no Origin and no cookie, and the HMAC signature is the
 * only proof that a delivery came from GitHub (ADR-0003). Nothing is read, parsed or
 * written before the signature over the raw body has been checked.
 */
export function webhookRouter(deps: WebhookRouteDeps): Router {
  const { config, db, redis, pipeline } = deps;
  const router = Router();

  router.post(
    "/webhooks/github",
    // Before the body is read: anyone can reach this endpoint, so a request that cannot be
    // a GitHub delivery is refused without buffering it (security audit, 1.2).
    (req: Request, res: Response, next: () => void) => {
      const encoding = req.get("content-encoding");
      if (encoding !== undefined && encoding.toLowerCase() !== "identity") {
        // GitHub never compresses deliveries; a gzip body could inflate 1000-fold.
        sendError(res, 415, "validation_failed", "Compressed deliveries are not accepted");
        return;
      }
      if (!looksLikeSignature(req.get("x-hub-signature-256"))) {
        req.log.warn("webhook signature rejected");
        sendError(res, 401, "unauthenticated", "Invalid signature");
        return;
      }
      if (
        !eventNameSchema.safeParse(req.get("x-github-event")).success ||
        !deliveryIdSchema.safeParse(req.get("x-github-delivery")).success
      ) {
        sendError(res, 400, "validation_failed", "Missing or invalid GitHub delivery headers");
        return;
      }
      next();
    },
    // Raw bytes for any content type: the signature covers exactly what GitHub sent.
    express.raw({ type: () => true, limit: WEBHOOK_BODY_LIMIT, inflate: false }),
    async (req: Request, res: Response) => {
      const body: unknown = req.body;
      const raw = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
      if (!verifySignature(config.github.webhookSecret, raw, req.get("x-hub-signature-256"))) {
        req.log.warn("webhook signature rejected");
        sendError(res, 401, "unauthenticated", "Invalid signature");
        return;
      }

      const event = eventNameSchema.safeParse(req.get("x-github-event"));
      const delivery = deliveryIdSchema.safeParse(req.get("x-github-delivery"));
      if (!event.success || !delivery.success) {
        // Checked before the body was read; kept so the types narrow here.
        sendError(res, 400, "validation_failed", "Missing or invalid GitHub delivery headers");
        return;
      }
      const deliveryId = delivery.data;
      const log = req.log.child({ deliveryId, event: event.data });

      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        sendError(res, 400, "validation_failed", "Webhook payload is not JSON");
        return;
      }

      switch (event.data) {
        case "ping":
          res.status(200).json({ status: "pong" });
          return;

        case "push": {
          const push = pushEventSchema.safeParse(payload);
          if (!push.success) {
            log.warn("push payload not understood");
            sendError(res, 400, "validation_failed", "Unexpected push payload");
            return;
          }
          const result = await handlePush(db, deliveryId, push.data);
          if (result.kind === "ignored") {
            log.info({ reason: result.reason }, "push ignored");
            res.status(202).json({ status: "ignored", reason: result.reason });
            return;
          }
          if (result.kind === "duplicate") {
            log.info("duplicate delivery");
            res.status(200).json({ status: "duplicate" });
            return;
          }
          // After the commit. If Redis fails here the builds still exist: the reconciler
          // re-queues them (1.3), and a missed flag only lets an old build finish.
          await afterCommit(log, result.buildIds, result.cancelFlags);
          log.info(
            {
              builds: result.buildIds.length,
              cancelFlags: result.cancelFlags.length,
              alreadyBuilt: result.alreadyBuilt,
            },
            "push queued builds",
          );
          res.status(200).json({
            // Every matching app already built this commit (replay guard): say so plainly.
            status: result.buildIds.length > 0 ? "queued" : "already_built",
            builds: result.buildIds.length,
            alreadyBuilt: result.alreadyBuilt,
          });
          return;
        }

        case "installation": {
          const installation = installationEventSchema.safeParse(payload);
          if (!installation.success) {
            log.warn("installation payload not understood");
            sendError(res, 400, "validation_failed", "Unexpected installation payload");
            return;
          }
          if (installation.data.installation.app_id !== config.github.appId) {
            log.warn("installation event for another app");
            res.status(202).json({ status: "ignored" });
            return;
          }
          const result = await handleInstallationEvent(db, deliveryId, installation.data);
          log.info({ action: installation.data.action, result: result.kind }, "installation event");
          res.status(result.kind === "ignored" ? 202 : 200).json({ status: result.kind });
          return;
        }

        case "installation_repositories":
          // Liman keeps no copy of an installation's repositories: the lists are read
          // from GitHub when needed, so there is nothing to update.
          res.status(200).json({ status: "ok" });
          return;

        default:
          res.status(202).json({ status: "ignored" });
      }
    },
  );

  async function afterCommit(
    log: Request["log"],
    buildIds: readonly string[],
    cancelFlags: readonly string[],
  ): Promise<void> {
    if (cancelFlags.length > 0) {
      try {
        const multi = redis.multi();
        for (const id of cancelFlags) {
          multi.set(buildCancelKey(id), "1", "EX", BUILD_CANCEL_TTL_SECONDS);
        }
        // ioredis reports per-command failures (READONLY, OOM) in the result, not by throwing.
        const replies = (await multi.exec()) ?? [];
        const failed = replies.filter(([err]) => err !== null).length;
        if (failed > 0) {
          log.error({ failed }, "could not set some build cancel flags");
        }
      } catch (error) {
        log.error({ err: safeError(error) }, "could not set build cancel flags");
      }
    }
    try {
      await pipeline.addBuilds(buildIds);
    } catch (error) {
      log.error({ err: safeError(error) }, "could not queue builds; the reconciler will");
    }
  }

  return router;
}
