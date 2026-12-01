import type { BuildStatus, LogLine } from "@liman/shared";
import { act } from "@testing-library/react";
import { vi } from "vitest";

type Listener = (event: MessageEvent<string>) => void;

/** jsdom has no EventSource. This one is driven by the test: open, send, end, drop. */
export class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: Listener | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  // --- Driven by tests ---------------------------------------------------------------

  open() {
    act(() => {
      this.readyState = FakeEventSource.OPEN;
      this.onopen?.();
    });
  }

  send(...lines: LogLine[]) {
    act(() => {
      for (const line of lines) {
        this.onmessage?.(
          new MessageEvent("message", {
            data: JSON.stringify(line),
            lastEventId: String(line.seq),
          }),
        );
      }
    });
  }

  /** A message whose data is not a log line (or not JSON at all). */
  sendRaw(data: string) {
    act(() => {
      this.onmessage?.(new MessageEvent("message", { data }));
    });
  }

  end(status: BuildStatus) {
    act(() => {
      const event = new MessageEvent("end", { data: JSON.stringify({ status }) });
      for (const listener of this.listeners.get("end") ?? []) listener(event);
    });
  }

  /** A dropped connection the browser will retry. */
  drop() {
    act(() => {
      this.readyState = FakeEventSource.CONNECTING;
      this.onerror?.();
    });
  }

  /** A non-SSE answer (e.g. 401): the browser gives up. */
  refuse() {
    act(() => {
      this.readyState = FakeEventSource.CLOSED;
      this.onerror?.();
    });
  }
}

export function stubEventSource() {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  return FakeEventSource;
}

/** The newest stream the page opened. */
export function lastStream(): FakeEventSource {
  const source = FakeEventSource.instances.at(-1);
  if (!source) throw new Error("no EventSource was opened");
  return source;
}

let seq = 0;

export function logLine(stream: LogLine["stream"], line: string, at?: number): LogLine {
  seq = at ?? seq + 1;
  return { seq, stream, line, ts: "2026-12-01T10:00:00.000Z" };
}
