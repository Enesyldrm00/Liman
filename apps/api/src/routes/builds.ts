import { apps, builds, safeError, sessions, type Database } from "@liman/db";
import {
  BUILD_CANCEL_TTL_SECONDS,
  WORKER_CANCELLABLE_BUILD_STATUSES,
  buildCancelKey,
  buildCursorSchema,
  buildLogChannel,
  logPageQuerySchema,
  logSeqHeaderSchema,
  type Build,
  type BuildLogMessage,
  type BuildPage,
  type BuildStatus,
  type LogPage,
} from "@liman/shared";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { Router, type Request, type Response } from "express";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { z } from "zod";
import type { LogHub } from "../logs/hub.js";
import {
  DEFAULT_LOG_STREAM_TIMING,
  readLogLines,
  streamBuildLogs,
  type LogStreamTiming,
} from "../logs/stream.js";
import { requireAuth } from "../middleware/session.js";
import { ownedApp } from "./apps.js";
import { currentUserId, sendError, sendValidation } from "./helpers.js";

// Builds and their logs (ROADMAP 1.4, section 10): history, detail, paged log, live log
// over SSE, and cancel.

export interface BuildRouteDeps {
  db: Database;
  redis: Redis;
  logHub: LogHub;
  logStreamTiming?: LogStreamTiming;
  /** Aborted on API shutdown; open log streams end so server.close() can finish. */
  shutdown?: AbortSignal;
  /** Open log streams per user and API process; one more gets a 429. */
  maxStreamsPerUser?: number;
}

/**
 * A person needs one stream per open build page; 20 is plenty. It bounds what one account
 * (or a page on a sibling subdomain riding its cookie) can keep open.
 */
export const MAX_STREAMS_PER_USER = 20;

export const BUILD_PAGE_SIZE = 20;

type BuildRow = typeof builds.$inferSelect;

export function toApiBuild(row: BuildRow): Build {
  return {
    id: row.id,
    appId: row.appId,
    trigger: row.trigger,
    commitSha: row.commitSha,
    commitMessage: row.commitMessage,
    commitAuthor: row.commitAuthor,
    status: row.status,
    failedStage: row.failedStage,
    errorMessage: row.errorMessage,
    imageRef: row.imageRef,
    queuedAt: row.queuedAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

const buildParamsSchema = z.object({ id: z.uuid() });
const listQuerySchema = z.object({ cursor: buildCursorSchema.optional() });

const workerCancellable: ReadonlySet<BuildStatus> = new Set(WORKER_CANCELLABLE_BUILD_STATUSES);

/**
 * Loads `:id` and checks the signed-in user owns its app. Answers 400, 404 or 403 and
 * returns null otherwise.
 */
async function ownedBuild(db: Database, req: Request, res: Response): Promise<BuildRow | null> {
  const params = buildParamsSchema.safeParse(req.params);
  if (!params.success) {
    sendValidation(res, "Invalid build ID", params.error);
    return null;
  }
  const [row] = await db
    .select({ build: builds, ownerId: apps.ownerId })
    .from(builds)
    .innerJoin(apps, eq(apps.id, builds.appId))
    .where(eq(builds.id, params.data.id))
    .limit(1);
  if (!row) {
    sendError(res, 404, "not_found", "Build not found");
    return null;
  }
  if (row.ownerId !== currentUserId(req)) {
    sendError(res, 403, "forbidden", "Not your build");
    return null;
  }
  return row.build;
}

export type CancelResult =
  /** It was `queued`; now `cancelled` (200). */
  | { kind: "cancelled"; build: BuildRow }
  /** It is running; the worker stops it at the flag (202). */
  | { kind: "flagged"; build: BuildRow }
  /** `deploying`, final, or gone (409). */
  | { kind: "conflict"; status: BuildStatus | null };

/**
 * ROADMAP section 8: a `queued` build is cancelled with a conditional update; a running
 * one gets the cancel flag and the worker stops it within a second; `deploying` and final
 * builds cannot be cancelled. `build` is the row as the caller read it, possibly stale.
 */
export async function cancelBuild(
  db: Database,
  redis: Pick<Redis, "set" | "publish">,
  build: BuildRow,
  log: Logger,
): Promise<CancelResult> {
  let current: BuildRow | undefined = build;
  if (build.status === "queued") {
    const [cancelled] = await db
      .update(builds)
      .set({ status: "cancelled", finishedAt: sql`now()` })
      .where(and(eq(builds.id, build.id), eq(builds.status, "queued")))
      .returning();
    if (cancelled) {
      log.info({ buildId: build.id }, "queued build cancelled");
      // No worker ran it, so nobody else tells open log streams it is over.
      const end: BuildLogMessage = { type: "end", status: "cancelled" };
      await redis
        .publish(buildLogChannel(build.id), JSON.stringify(end))
        .catch((error: unknown) => {
          log.warn({ err: safeError(error) }, "could not publish build end");
        });
      return { kind: "cancelled", build: cancelled };
    }
    // Scenario 5: 0 rows, so the worker claimed it meanwhile (or it was cancelled). Look
    // again and fall through to the flag.
    [current] = await db.select().from(builds).where(eq(builds.id, build.id));
  }
  if (!current || !workerCancellable.has(current.status)) {
    return { kind: "conflict", status: current?.status ?? null };
  }
  await redis.set(buildCancelKey(current.id), "1", "EX", BUILD_CANCEL_TTL_SECONDS);
  log.info({ buildId: current.id, status: current.status }, "build cancel requested");
  return { kind: "flagged", build: current };
}

export function buildsRouter(deps: BuildRouteDeps): Router {
  const { db, redis, logHub } = deps;
  const timing = deps.logStreamTiming ?? DEFAULT_LOG_STREAM_TIMING;
  const maxStreams = deps.maxStreamsPerUser ?? MAX_STREAMS_PER_USER;
  /** Open log streams per user ID, in this process. */
  const openStreams = new Map<string, number>();
  const router = Router();

  router.use("/builds", requireAuth);

  /** Newest first. The cursor is the last build's ID; ties on `queued_at` go by ID. */
  router.get("/apps/:id/builds", requireAuth, async (req, res) => {
    const app = await ownedApp(db, req, res);
    if (!app) return;
    const query = listQuerySchema.safeParse(req.query);
    if (!query.success) {
      sendValidation(res, "Invalid cursor", query.error);
      return;
    }
    const cursor = query.data.cursor;
    // Compared in SQL against the cursor row: JavaScript dates would lose the microseconds.
    const after = cursor
      ? sql`(${builds.queuedAt}, ${builds.id}) < (select b.queued_at, b.id from builds b where b.id = ${cursor} and b.app_id = ${app.id})`
      : undefined;
    const rows = await db
      .select()
      .from(builds)
      .where(and(eq(builds.appId, app.id), after))
      .orderBy(desc(builds.queuedAt), desc(builds.id))
      .limit(BUILD_PAGE_SIZE + 1);
    const items = rows.slice(0, BUILD_PAGE_SIZE);
    const last = items.at(-1);
    const body: BuildPage = {
      items: items.map(toApiBuild),
      nextCursor: rows.length > BUILD_PAGE_SIZE && last ? last.id : null,
    };
    res.json(body);
  });

  router.get("/builds/:id", async (req, res) => {
    const build = await ownedBuild(db, req, res);
    if (build) res.json(toApiBuild(build));
  });

  router.get("/builds/:id/logs", async (req, res) => {
    const build = await ownedBuild(db, req, res);
    if (!build) return;
    const query = logPageQuerySchema.safeParse(req.query);
    if (!query.success) {
      sendValidation(res, "Invalid query", query.error);
      return;
    }
    const { after_seq: afterSeq, limit } = query.data;
    const lines = await readLogLines(db, build.id, afterSeq, limit);
    const last = lines.at(-1);
    const body: LogPage = {
      lines,
      nextAfterSeq: lines.length === limit && last ? last.seq : null,
    };
    res.json(body);
  });

  router.get("/builds/:id/logs/stream", async (req, res) => {
    const build = await ownedBuild(db, req, res);
    if (!build) return;
    // A reconnecting EventSource sends Last-Event-ID; the first request may pass after_seq.
    const header = req.get("Last-Event-ID");
    const resume = header === undefined ? undefined : logSeqHeaderSchema.safeParse(header);
    const query = logPageQuerySchema.pick({ after_seq: true }).safeParse(req.query);
    if (resume?.success === false || !query.success) {
      sendValidation(res, "Invalid Last-Event-ID or after_seq");
      return;
    }
    const userId = currentUserId(req);
    const open = openStreams.get(userId) ?? 0;
    if (open >= maxStreams) {
      sendError(res, 429, "rate_limited", "Too many open log streams; close some build pages");
      return;
    }
    openStreams.set(userId, open + 1);
    res.once("close", () => {
      const left = (openStreams.get(userId) ?? 1) - 1;
      if (left > 0) openStreams.set(userId, left);
      else openStreams.delete(userId);
    });
    const sessionId = req.auth?.sessionId;
    await streamBuildLogs(res, {
      db,
      hub: logHub,
      timing,
      logger: req.log,
      buildId: build.id,
      afterSeq: resume?.data ?? query.data.after_seq,
      ...(deps.shutdown ? { shutdown: deps.shutdown } : {}),
      // Signing out deletes the session row; expiry is checked here too. The allow list
      // only changes with a restart, which ends every stream anyway.
      stillAuthorized: async () => {
        if (!sessionId) return false;
        const [row] = await db
          .select({ id: sessions.id })
          .from(sessions)
          .where(and(eq(sessions.id, sessionId), gt(sessions.expiresAt, sql`now()`)));
        return row !== undefined;
      },
    });
  });

  router.post("/builds/:id/cancel", async (req, res) => {
    const build = await ownedBuild(db, req, res);
    if (!build) return;
    const result = await cancelBuild(db, redis, build, req.log);
    if (result.kind === "conflict") {
      sendError(res, 409, "conflict", `A ${result.status ?? "missing"} build cannot be cancelled`);
      return;
    }
    res.status(result.kind === "cancelled" ? 200 : 202).json(toApiBuild(result.build));
  });

  return router;
}
