import { buildLogs, builds, type Database } from "@liman/db";
import {
  MAX_LOG_PAGE_SIZE,
  SSE_END_EVENT,
  isTerminalBuildStatus,
  type BuildLogMessage,
  type BuildStatus,
  type LogLine,
} from "@liman/shared";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Response } from "express";
import type { Logger } from "pino";
import type { LogHub } from "./hub.js";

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
}

export const DEFAULT_LOG_STREAM_TIMING: LogStreamTiming = {
  heartbeatMs: 15_000,
  endGraceMs: 5_000,
  degradedPollMs: 2_000,
};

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
}

/** Serves one SSE client until the build ends or the client goes away. */
export async function streamBuildLogs(res: Response, options: StreamOptions): Promise<void> {
  const { db, hub, timing, buildId, logger } = options;
  let lastSeq = options.afterSeq;
  let done = false;
  let live = false;
  const buffered: BuildLogMessage[] = [];
  let unsubscribe: () => void = () => undefined;
  const timers: { interval?: NodeJS.Timeout; grace?: NodeJS.Timeout } = {};
  // `done` changes in callbacks; read through this so the checks after an await are kept.
  const isDone = () => done;
  // Every write goes through this chain, so history, buffered and live lines never
  // interleave and `lastSeq` only grows.
  let chain: Promise<void> = Promise.resolve();

  const finish = () => {
    if (done) return;
    done = true;
    clearInterval(timers.interval);
    clearTimeout(timers.grace);
    unsubscribe();
    res.end();
  };
  res.on("close", finish);

  const serial = (task: () => Promise<void>) => {
    chain = chain
      .then(() => (done ? undefined : task()))
      .catch((error: unknown) => {
        logger.warn({ buildId, errorMessage: (error as Error).message }, "log stream failed");
        finish();
      });
    return chain;
  };

  /** Writes and waits for the socket to drain, so a slow client does not fill our memory. */
  const write = async (chunk: string) => {
    if (done || chunk === "") return;
    if (res.write(chunk)) return;
    await new Promise<void>((resolve) => {
      const go = () => {
        res.off("drain", go);
        res.off("close", go);
        resolve();
      };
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
    for (;;) {
      const page = await readLogLines(db, buildId, lastSeq, MAX_LOG_PAGE_SIZE);
      await sendLines(page);
      if (page.length < MAX_LOG_PAGE_SIZE || done) return;
    }
  };

  const sendEnd = async (status: BuildStatus) => {
    await write(`event: ${SSE_END_EVENT}\ndata: ${JSON.stringify({ status })}\n\n`);
    finish();
  };

  const handle = async (message: BuildLogMessage) => {
    if (message.type === "end") {
      // Lines published before `end` are already handled; a lost publish is in the table.
      await catchUp();
      await sendEnd(message.status);
      return;
    }
    const first = message.lines[0];
    // A gap means a publish was lost (or we reconnected to Redis): the table has the lines.
    if (first && first.seq > lastSeq + 1) await catchUp();
    await sendLines(message.lines);
  };

  /** Ends the stream for a final build that will not get (or did not get) an `end`. */
  const checkFinal = async () => {
    const [row] = await db
      .select({
        status: builds.status,
        settled: sql<boolean>`${builds.finishedAt} is null or ${builds.finishedAt} < now() - make_interval(secs => ${timing.endGraceMs / 1000})`,
      })
      .from(builds)
      .where(eq(builds.id, buildId));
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

  // 1. Subscribe first; until the history is sent, messages wait in `buffered`.
  let subscribed = true;
  try {
    unsubscribe = await hub.subscribe(buildId, {
      onMessage(message) {
        if (live) void serial(() => handle(message));
        else buffered.push(message);
      },
      onClose: finish,
    });
  } catch (error) {
    subscribed = false;
    logger.warn(
      { buildId, errorMessage: (error as Error).message },
      "log subscription failed, polling the table instead",
    );
  }
  if (isDone()) {
    unsubscribe();
    return;
  }

  // 2–5. History from the table, then the buffer, then live.
  await serial(async () => {
    await catchUp();
    live = true;
    for (const message of buffered.splice(0)) {
      await handle(message);
    }
    await checkFinal();
  });

  // Heartbeat, plus a catch-up read: covers a lost publish and a missing `end`.
  timers.interval = setInterval(
    () =>
      void serial(async () => {
        await write(": heartbeat\n\n");
        await catchUp();
        await checkFinal();
      }),
    subscribed ? timing.heartbeatMs : timing.degradedPollMs,
  );
  if (isDone()) clearInterval(timers.interval);
}
