import {
  BUILD_STATUSES,
  SSE_END_EVENT,
  logLineSchema,
  type BuildStatus,
  type LogLine,
} from "@liman/shared";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { buildLogStreamPath } from "../api/endpoints";

// The live build log (ROADMAP section 11, panel side). EventSource reconnects by itself
// and sends `Last-Event-ID`, so the server resumes after the last line we got.

export type LogConnection =
  /** First connection, or the browser is reconnecting after a drop. */
  | "connecting"
  | "open"
  /** The build is over and every line has arrived; the stream is closed. */
  | "ended"
  /** The server refused the stream (e.g. signed out); the browser does not retry. */
  | "failed";

export interface BuildLog {
  lines: LogLine[];
  connection: LogConnection;
  /** Final status from the `end` event. */
  endStatus: BuildStatus | null;
}

const endSchema = z.object({ status: z.enum(BUILD_STATUSES) });

/** `data` of an event, or undefined when it is not JSON (never from our server). */
function parseData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

/** Lines are added to the list in batches: a 20,000-line history would re-render per line. */
const FLUSH_MS = 50;

/** Opens the stream for `buildId`; `onEnd` runs once when the build's `end` arrives. */
export function useBuildLog(buildId: string, onEnd?: (status: BuildStatus) => void): BuildLog {
  // Tagged with its build: after navigating to another build the old lines are not shown,
  // without resetting state inside the effect.
  const [state, setState] = useState<BuildLog & { buildId: string }>(() => initial(buildId));

  const onEndRef = useRef(onEnd);
  useEffect(() => {
    onEndRef.current = onEnd;
  });

  useEffect(() => {
    const update = (change: (s: BuildLog) => Partial<BuildLog>) => {
      setState((s) => {
        const base = s.buildId === buildId ? s : initial(buildId);
        return { ...base, ...change(base) };
      });
    };
    const source = new EventSource(buildLogStreamPath(buildId));
    let lastSeq = 0;
    let pending: LogLine[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (pending.length === 0) return;
      const batch = pending;
      pending = [];
      update((s) => ({ lines: s.lines.concat(batch) }));
    };

    source.onopen = () => {
      update(() => ({ connection: "open" }));
    };
    source.onmessage = (event: MessageEvent<string>) => {
      const parsed = logLineSchema.safeParse(parseData(event.data));
      // The server never repeats a seq; this guards the list against a bad resume.
      if (!parsed.success || parsed.data.seq <= lastSeq) return;
      lastSeq = parsed.data.seq;
      pending.push(parsed.data);
      timer ??= setTimeout(flush, FLUSH_MS);
    };
    source.addEventListener(SSE_END_EVENT, (event: MessageEvent<string>) => {
      // Closed by us: otherwise EventSource would reconnect after the server hangs up.
      source.close();
      flush();
      const parsed = endSchema.safeParse(parseData(event.data));
      const status = parsed.success ? parsed.data.status : null;
      update(() => ({ connection: "ended", endStatus: status }));
      if (status) onEndRef.current?.(status);
    });
    source.onerror = () => {
      // A dropped connection is retried by the browser; a non-SSE answer (401, 404) is not.
      const next = source.readyState === EventSource.CLOSED ? "failed" : "connecting";
      update((s) => (s.connection === "ended" ? {} : { connection: next }));
    };
    return () => {
      source.close();
      clearTimeout(timer);
    };
  }, [buildId]);

  return state.buildId === buildId ? state : initial(buildId);
}

function initial(buildId: string): BuildLog & { buildId: string } {
  return { buildId, lines: [], connection: "connecting", endStatus: null };
}
