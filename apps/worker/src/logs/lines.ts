import type { LogStream } from "@liman/shared";

// Turns subprocess output into log lines (ROADMAP section 11). 1.3 keeps the lines in
// memory for error messages; 1.4 writes them to the database and publishes them.

/** Longer lines are cut (ROADMAP section 11). */
export const MAX_LINE_LENGTH = 4096;

export type LineSink = (stream: LogStream, line: string) => void;

/**
 * Masks known secrets in a line before anyone sees it: installation tokens, the webhook
 * secret, env values. Longer secrets are replaced first, so one secret that contains
 * another is masked whole. Empty and very short values are skipped; masking "a" would turn
 * the whole log into stars without hiding anything.
 */
export function createMasker(secrets: Iterable<string>): (line: string) => string {
  const list = [...new Set(secrets)]
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);
  return (line) => {
    let out = line;
    for (const secret of list) {
      if (out.includes(secret)) {
        out = out.split(secret).join("****");
      }
    }
    return out;
  };
}

const cutLine = (line: string) =>
  line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line;

/**
 * A forced split of an endless line keeps this many characters for the next piece, so a
 * secret that straddles the split point is still seen whole by the masker.
 */
const SPLIT_OVERLAP = 1024;

/**
 * Splits a byte stream into lines. `\r\n` and `\n` end a line; a lone `\r` (Docker's
 * progress output redraws a line with it) also ends one, so progress updates are not glued
 * together. Call `flush` at the end of the stream for a last line without a newline.
 *
 * `mask` runs on the whole line **before** it is cut to {@link MAX_LINE_LENGTH}: masking
 * after the cut could leave the first half of a secret that sits on the cut point.
 */
export function createLineSplitter(
  onLine: (line: string) => void,
  mask: (line: string) => string = (line) => line,
) {
  let pending = "";
  const decoder = new TextDecoder();
  const out = (line: string) => {
    onLine(cutLine(mask(line)));
  };
  const emit = (text: string) => {
    // A `\r` at the very end may be the first half of a `\r\n` split across chunks: keep
    // it with the unfinished line and decide when the next chunk arrives.
    const carry = text.endsWith("\r") ? "\r" : "";
    const parts = (carry ? text.slice(0, -1) : text).split(/\r\n|\r|\n/);
    pending = (parts.pop() ?? "") + carry;
    for (const part of parts) {
      out(part);
    }
    // Do not let one endless line grow without bound. Only its first 4 KB are shown
    // anyway; the end is kept so the next piece starts with it.
    if (pending.length > MAX_LINE_LENGTH * 4) {
      out(pending);
      pending = pending.slice(-SPLIT_OVERLAP);
    }
  };
  return {
    write(chunk: Buffer | string) {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      emit(pending + text);
    },
    flush() {
      const rest = pending + decoder.decode();
      pending = "";
      if (rest !== "") {
        out(rest.replace(/\r$/, ""));
      }
    },
  };
}

/** Keeps the last `size` lines, e.g. to put the end of a failed build's output in its error. */
export function createTail(size: number) {
  const lines: string[] = [];
  return {
    push(line: string) {
      lines.push(line);
      if (lines.length > size) {
        lines.shift();
      }
    },
    text: () => lines.join("\n"),
  };
}
