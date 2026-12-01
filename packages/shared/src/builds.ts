import { z } from "zod";
import { cursorPageSchema } from "./github.js";
import { BUILD_STAGES, BUILD_STATUSES, BUILD_TRIGGERS, LOG_STREAMS } from "./status.js";

// Builds and their logs (ROADMAP 1.4, sections 10 and 11): API bodies, the pub/sub
// messages from the worker to the API, and the limits both sides agree on.

/** ROADMAP section 11: lines kept per build; past this one warning line is written. */
export const MAX_LOG_LINES_PER_BUILD = 20_000;

/** ROADMAP section 10: `GET /api/builds/:id/logs?limit=` is at most this. */
export const MAX_LOG_PAGE_SIZE = 1000;

/** Redis channel the worker publishes a build's new lines and its `end` message on. */
export const buildLogChannel = (buildId: string) => `liman:build:${buildId}:logs`;

export const logLineSchema = z.object({
  /** Per-build, increasing. The SSE `id` of the line, so `Last-Event-ID` resumes after it. */
  seq: z.number().int().positive(),
  stream: z.enum(LOG_STREAMS),
  line: z.string(),
  ts: z.iso.datetime(),
});
export type LogLine = z.infer<typeof logLineSchema>;

/**
 * Published by the worker on {@link buildLogChannel}. `lines` only after they are in
 * `build_logs`; `end` after the last lines, once the build has its final status.
 */
export const buildLogMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("lines"), lines: z.array(logLineSchema) }),
  z.object({ type: z.literal("end"), status: z.enum(BUILD_STATUSES) }),
]);
export type BuildLogMessage = z.infer<typeof buildLogMessageSchema>;

export const buildSchema = z.object({
  id: z.uuid(),
  appId: z.uuid(),
  trigger: z.enum(BUILD_TRIGGERS),
  commitSha: z.string(),
  commitMessage: z.string().nullable(),
  commitAuthor: z.string().nullable(),
  status: z.enum(BUILD_STATUSES),
  failedStage: z.enum(BUILD_STAGES).nullable(),
  errorMessage: z.string().nullable(),
  imageRef: z.string().nullable(),
  queuedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type Build = z.infer<typeof buildSchema>;

export const buildPageSchema = cursorPageSchema(buildSchema);
export type BuildPage = z.infer<typeof buildPageSchema>;

/** `?cursor=` for the build list: opaque to clients. */
export const buildCursorSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/, "Invalid cursor");

/** `after_seq` and `limit` of `GET /api/builds/:id/logs` (query strings, hence coerced). */
export const logPageQuerySchema = z.object({
  after_seq: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.coerce.number().int().min(1).max(MAX_LOG_PAGE_SIZE).default(MAX_LOG_PAGE_SIZE),
});

export const logPageSchema = z.object({
  lines: z.array(logLineSchema),
  /** Pass as `after_seq` for the next page; null when there are no more lines yet. */
  nextAfterSeq: z.number().int().nullable(),
});
export type LogPage = z.infer<typeof logPageSchema>;

/** SSE event names on `GET /api/builds/:id/logs/stream`; plain lines use the default event. */
export const SSE_END_EVENT = "end";
