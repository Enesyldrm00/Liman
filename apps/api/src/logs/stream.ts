import { buildLogs, builds, safeError, type Database } from "@liman/db";
import {
  MAX_LOG_PAGE_SIZE,
  SSE_END_EVENT,
  isTerminalBuildStatus,
  type BuildStatus,
  type LogLine,
} from "@liman/shared";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Response } from "express";
import type { Logger } from "pino";
import { LogHubClosedError, type LogHub } from "./hub.js";

// Live build log over SSE (ROADMAP section 11, ADR-0007):
//   subscribe → read the table after the client's last seq → send the buffered messages
//   (skipping seqs already sent) → live.
// The worker stores a line before it publishes it, so a line is either in the table when
// we read it or arrives on the channel after we subscribed. `seq` removes the overlap.

export interface LogStreamTiming {
  /** ROADMAP section 11: a comment line every 15 s against proxy timeouts. */
  heartbeatMs: number;
  /**
   * A final build whose `end` message never came (cancelled by the API, reaped, or the
   * publish was lost) is closed this long after it finished: the worker writes its last
   * lines just after the final status.
   */
  endGraceMs: number;
  /** Without a subscription (Redis down) the table is polled this often instead. */
  degradedPollMs: number;
  /** A client that does not read for this long is dropped; it reconnects and resumes. */
  writeTimeoutMs: number;
}

export const DEFAULT_LOG_STREAM_TIMING: LogStreamTiming = {
  heartbeatMs: 15_000,
  endGraceMs: 5_000,
  degradedPollMs: 2_000,
  writeTimeoutMs: 30_000,
};

/**
 * Live messages kept per client while it is busy (reading history, or waiting for a slow
 * socket). Past this the client only remembers that it is behind and reads the table
 * later: the lines are there, so memory per client stays small.
 */
const MAX_QUEUED_MESSAGES = 10;

/** Lines of a build after `afterSeq`, in order. */
export async function readLogLines(
  db: Database,
  buildId: string,
  afterSeq: number,
  limit: number,
): Promise<LogLine[]> {
  const rows = await db
    .select({
      seq: buildLogs.seq,
      stream: buildLogs.stream,
      line: buildLogs.line,
      ts: buildLogs.ts,
    })
    .from(buildLogs)
    .where(and(eq(buildLogs.buildId, buildId), gt(buildLogs.seq, afterSeq)))
    .orderBy(asc(buildLogs.seq))
    .limit(limit);
  return rows.map((row) => ({ ...row, ts: row.ts.toISOString() }));
}

const lineEvent = (line: LogLine) => `id: ${String(line.seq)}\ndata: ${JSON.stringify(line)}\n\n`;

export interface StreamOptions {
  db: Database;
  hub: LogHub;
  timing: LogStreamTiming;
  logger: Logger;
  buildId: string;
  /** The last seq the client has; lines after it are sent. */
  afterSeq: number;
  /** Aborted when the API shuts down: the stream ends and the browser reconnects. */
  shutdown?: AbortSignal;
  /**
   * Checked on every heartbeat: false ends the stream (signed out, session revoked or
   * expired). The browser's reconnect then gets a 401.
   */
  stillAuthorized?: () => Promise<boolean>;
}

/** Serves one SSE client until the build ends, the client goes away or the API stops. */
export async function streamBuildLogs(res: Response, options: StreamOptions): Promise<void> {
  const { db, hub, timing, buildId, logger, shutdown, stillAuthorized } = options;
  let lastSeq = options.afterSeq;
  let done = false;
  // `done` changes in callbacks; read through this so the checks after an await are kept.
  const isDone = () => done;
  let unsubscribe: () => void = () => undefined;
  const timers: { interval?: NodeJS.Timeout; grace?: NodeJS.Timeout } = {};

  // Live messages wait here until the client is free; see MAX_QUEUED_MESSAGES.
  let live = false;
  const queued: LogLine[][] = [];
  let behind = false;
  let endStatus: BuildStatus | null = null;

  // Every write goes through this chain, so history, queued and live lines never
  // interleave and `lastSeq` only grows.
  let chain: Promise<void> = Promise.resolve();

  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(timers.interval);
    clearTimeout(timers.grace);
    shutdown?.removeEventListener("abort", finish);
    unsubscribe();
    queued.length = 0;
    res.end();
  };
  res.on("close", finish);
  shutdown?.addEventListener("abort", finish, { once: true });
  if (shutdown?.aborted) finish();

  const serial = (task: () => Promise<void>) => {
    chain = chain
      .then(() => (done ? undefined : task()))
      .catch((error: unknown) => {
        logger.warn({ buildId, err: safeError(error) }, "log stream failed");
        finish();
      });
    return chain;
  };

  /**
   * Writes and waits for the socket to drain, so a slow client does not fill our memory.
   * A client that does not drain within the write timeout is dropped.
   */
  const write = async (chunk: string) => {
    if (done || chunk === "") return;
    if (res.write(chunk)) return;
    await new Promise<void>((resolve) => {
      const go = () => {
        clearTimeout(timer);
        res.off("drain", go);
        res.off("close", go);
        resolve();
      };
      const timer = setTimeout(() => {
        logger.info({ buildId }, "log stream client is not reading, closing");
        go();
        finish();
      }, timing.writeTimeoutMs);
      res.on("drain", go);
      res.on("close", go);
    });
  };

  const sendLines = async (lines: readonly LogLine[]) => {
    let chunk = "";
    for (const line of lines) {
      if (line.seq > lastSeq) {
        chunk += lineEvent(line);
        lastSeq = line.seq;
      }
    }
    await write(chunk);
  };

  /** Everything in the table after `lastSeq`, page by page. */
  const catchUp = async () => {
    while (!isDone()) {
      const page = await readLogLines(db, buildId, lastSeq, MAX_LOG_PAGE_SIZE);
      await sendLines(page);
      if (page.length < MAX_LOG_PAGE_SIZE) return;
    }
  };

  const sendEnd = async (status: BuildStatus) => {
    await write(`event: ${SSE_END_EVENT}\ndata: ${JSON.stringify({ status })}\n\n`);
    finish();
  };

  /** Sends what arrived live: queued lines, then a catch-up if any were dropped, then `end`. */
  const drainLive = async () => {
    while (!isDone()) {
      const lines = queued.shift();
      if (!lines) break;
      const first = lines[0];
      // A gap means a publish was lost (or we reconnected to Redis): the table has the lines.
      if (first && first.seq > lastSeq + 1) await catchUp();
      await sendLines(lines);
    }
    if (behind) {
      behind = false;
      await catchUp();
    }
    if (endStatus !== null && !isDone()) {
      // Lines published before `end` are handled above; a lost publish is in the table.
      await catchUp();
      await sendEnd(endStatus);
    }
  };

  let drainScheduled = false;
  const scheduleDrain = () => {
    if (!live || drainScheduled || done) return;
    drainScheduled = true;
    void serial(async () => {
      drainScheduled = false;
      await drainLive();
    });
  };

  /** Ends the stream for a final build that will not get (or did not get) an `end`. */
  const checkFinal = async () => {
    if (isDone()) return;
    const [row] = await db
      .select({
        status: builds.status,
        settled: sql<boolean>`${builds.finishedAt} is null or ${builds.finishedAt} < now() - make_interval(secs => ${timing.endGraceMs / 1000})`,
      })
      .from(builds)
      .where(eq(builds.id, buildId));
    if (isDone()) return;
    if (!row) {
      finish();
      return;
    }
    if (!isTerminalBuildStatus(row.status)) return;
    if (row.settled) {
      await catchUp();
      await sendEnd(row.status);
    } else {
      // Just finished: the worker's last lines and `end` are probably on their way.
      clearTimeout(timers.grace);
      timers.grace = setTimeout(() => void serial(checkFinal), timing.endGraceMs);
    }
  };

  res.status(200);
  res.set({
    "Content-Type": "text/event-stream; charset=utf-8",
    // no-transform: a proxy must not compress (and so buffer) the stream.
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  await write("retry: 3000\n\n");
  if (isDone()) return;

  // 1. Subscribe first; until the history is sent, messages wait in `queued`.
  let subscribed = true;
  try {
    const remove = await hub.subscribe(buildId, {
      onMessage(message) {
        if (done) return;
        if (message.type === "end") endStatus = message.status;
        else if (queued.length < MAX_QUEUED_MESSAGES) queued.push(message.lines);
        else behind = true;
        scheduleDrain();
      },
      onClose: finish,
    });
    unsubscribe = remove;
  } catch (error) {
    if (error instanceof LogHubClosedError) {
      // The API is shutting down; polling would keep server.close() waiting.
      finish();
      return;
    }
    subscribed = false;
    logger.warn(
      { buildId, err: safeError(error) },
      "log subscription failed, polling the table instead",
    );
  }
  if (isDone()) {
    unsubscribe();
    return;
  }

  // 2–5. History from the table, then the queued messages, then live.
  await serial(async () => {
    await catchUp();
    live = true;
    await drainLive();
    await checkFinal();
  });

  // Heartbeat, plus a catch-up read: covers a lost publish and a missing `end`. A tick is
  // skipped while the previous one still waits (e.g. on a slow socket).
  let ticking = false;
  timers.interval = setInterval(
    () => {
      if (ticking) return;
      ticking = true;
      void serial(async () => {
        if (stillAuthorized && !(await stillAuthorized())) {
          logger.info({ buildId }, "session ended, closing log stream");
          finish();
          return;
        }
        await write(": heartbeat\n\n");
        await catchUp();
        await checkFinal();
      }).finally(() => {
        ticking = false;
      });
    },
    subscribed ? timing.heartbeatMs : timing.degradedPollMs,
  );
  if (isDone()) clearInterval(timers.interval);
}
