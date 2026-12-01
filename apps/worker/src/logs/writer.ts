import { buildLogs as buildLogsTable, builds, errorFields, type Database } from "@liman/db";
import {
  MAX_LOG_LINES_PER_BUILD,
  buildLogChannel,
  isTerminalBuildStatus,
  type BuildLogMessage,
  type LogLine,
} from "@liman/shared";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import { createMasker, type LineSink } from "./lines.js";

// Build output on its way to the panel (ROADMAP section 11, ADR-0007). Lines are numbered
// per build, written to `build_logs` in small batches and only then published on Redis.
// The order matters: a reader that subscribes and then reads the table cannot miss a line
// (see the SSE route in the API).

/** Publishes on a Redis channel; ioredis' `publish` fits. */
export interface LogPublisher {
  publish(channel: string, message: string): Promise<unknown>;
}

export interface BuildLogWriter {
  /** One line of output. Ignored after `close`. */
  readonly log: LineSink;
  /** Values to mask from now on (env values once they are decrypted). */
  addSecrets(values: Iterable<string>): void;
  /**
   * Writes what is left, then publishes `end` with the build's final status. Call once the
   * build has its final status. Never throws: a log problem must not change the outcome.
   */
  close(): Promise<void>;
}

export interface BuildLogs {
  open(buildId: string): BuildLogWriter;
}

export interface BuildLogOptions {
  db: Database;
  publisher: LogPublisher;
  logger: Logger;
  /** ROADMAP section 11: a batch is written every 250 ms … */
  flushMs?: number;
  /** … or as soon as it has 100 lines. */
  batchSize?: number;
  maxLines?: number;
}

export const logLimitMessage = (max: number) =>
  `Log limit of ${String(max)} lines reached; further output of this build is not kept`;

/**
 * Postgres `text` cannot hold NUL; a binary blob in the build output would fail the whole
 * batch insert. It becomes the replacement character instead.
 */
// eslint-disable-next-line no-control-regex -- NUL is exactly what is replaced
const cleanLine = (line: string) => line.replace(/\u0000/g, "�");

export function createBuildLogs(options: BuildLogOptions): BuildLogs {
  const { db, publisher, logger } = options;
  const flushMs = options.flushMs ?? 250;
  const batchSize = options.batchSize ?? 100;
  const maxLines = options.maxLines ?? MAX_LOG_LINES_PER_BUILD;

  return {
    open(buildId) {
      const channel = buildLogChannel(buildId);
      const log = logger.child({ buildId });
      let secrets: string[] = [];
      let mask = (line: string) => line;
      let seq = 0;
      let pending: LogLine[] = [];
      let timer: NodeJS.Timeout | undefined;
      let limitReached = false;
      let closed = false;
      // Batches are written one after the other, so lines reach the table (and the
      // channel) in `seq` order.
      let chain: Promise<void> = Promise.resolve();

      const publish = async (message: BuildLogMessage) => {
        try {
          await publisher.publish(channel, JSON.stringify(message));
        } catch (error) {
          // Live readers miss these lines until their next catch-up read; the table has them.
          log.warn(errorFields(error), "could not publish build log");
        }
      };

      const write = async (batch: LogLine[]) => {
        try {
          await db.insert(buildLogsTable).values(
            batch.map((l) => ({
              buildId,
              seq: l.seq,
              stream: l.stream,
              line: l.line,
              ts: new Date(l.ts),
            })),
          );
        } catch (error) {
          // Not published either: a line that is not in the table would vanish on reload.
          // errorFields: the query's parameters are the lines themselves; they must not end
          // up in the worker's own log.
          log.warn(
            { ...errorFields(error), lines: batch.length },
            "could not store build log lines",
          );
          return;
        }
        await publish({ type: "lines", lines: batch });
      };

      const flush = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (pending.length > 0) {
          const batch = pending;
          pending = [];
          chain = chain.then(() => write(batch));
        }
        return chain;
      };

      const push: LineSink = (stream, line) => {
        seq += 1;
        pending.push({ seq, stream, line: cleanLine(line), ts: new Date().toISOString() });
        if (pending.length >= batchSize) {
          void flush();
        } else {
          timer ??= setTimeout(() => void flush(), flushMs);
        }
      };

      return {
        log(stream, line) {
          if (closed || limitReached) return;
          if (seq >= maxLines) {
            limitReached = true;
            push("system", logLimitMessage(maxLines));
            return;
          }
          push(stream, mask(line));
        },

        addSecrets(values) {
          secrets = [...secrets, ...values];
          mask = createMasker(secrets);
        },

        async close() {
          if (closed) return;
          closed = true;
          await flush();
          try {
            const [row] = await db
              .select({ status: builds.status })
              .from(builds)
              .where(eq(builds.id, buildId));
            // Not final (should not happen): no `end`; readers notice the status later.
            if (row && isTerminalBuildStatus(row.status)) {
              await publish({ type: "end", status: row.status });
            }
          } catch (error) {
            log.warn(errorFields(error), "could not publish build end");
          }
        },
      };
    },
  };
}

/** For tests and for runs without a log store: drops every line. */
export const discardBuildLogs: BuildLogs = {
  open: () => ({
    log: () => undefined,
    addSecrets: () => undefined,
    close: () => Promise.resolve(),
  }),
};
