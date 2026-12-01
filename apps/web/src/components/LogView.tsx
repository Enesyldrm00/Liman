import type { LogLine } from "@liman/shared";
import { useLayoutEffect, useRef, useState } from "react";
import type { LogConnection } from "../hooks/useBuildLog";

const STREAM_STYLES: Record<LogLine["stream"], string> = {
  stdout: "text-slate-100",
  stderr: "text-red-400",
  system: "text-sky-300 font-semibold",
};

const CONNECTION_LABELS: Record<LogConnection, { text: string; dot: string }> = {
  connecting: { text: "Connecting…", dot: "bg-amber-400" },
  open: { text: "Live", dot: "bg-emerald-500" },
  ended: { text: "Log complete", dot: "bg-slate-400" },
  failed: { text: "Disconnected", dot: "bg-red-500" },
};

/** Within this many pixels of the bottom counts as "at the bottom". */
const BOTTOM_SLACK_PX = 24;

/** True when the box is scrolled to (about) its end. */
export function isAtBottom(box: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">) {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= BOTTOM_SLACK_PX;
}

/**
 * Build output. Follows new lines while the reader is at the bottom; scrolling up stops
 * that, scrolling back down resumes it.
 */
export function LogView({ lines, connection }: { lines: LogLine[]; connection: LogConnection }) {
  const box = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);

  useLayoutEffect(() => {
    if (follow && box.current) {
      box.current.scrollTop = box.current.scrollHeight;
    }
  }, [lines, follow]);

  const label = CONNECTION_LABELS[connection];
  return (
    <div>
      <div className="mb-2 flex items-center justify-between text-xs text-slate-600">
        <span role="status" className="flex items-center gap-1.5">
          <span aria-hidden className={`inline-block h-2 w-2 rounded-full ${label.dot}`} />
          {label.text}
        </span>
        {!follow && (
          <button
            type="button"
            onClick={() => {
              setFollow(true);
            }}
            className="underline"
          >
            Follow output
          </button>
        )}
      </div>
      <div
        ref={box}
        data-testid="build-log"
        onScroll={(event) => {
          setFollow(isAtBottom(event.currentTarget));
        }}
        className="h-[32rem] overflow-auto rounded-md bg-slate-950 p-3 font-mono text-xs leading-5"
      >
        {lines.length === 0 ? (
          <p className="text-slate-400">
            {connection === "ended" ? "No output." : "Waiting for output…"}
          </p>
        ) : (
          lines.map((line) => (
            <div
              key={line.seq}
              data-stream={line.stream}
              className={`whitespace-pre-wrap break-all ${STREAM_STYLES[line.stream]}`}
            >
              {line.line}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
