import type { LogStream } from "@liman/shared";

// Turns subprocess output into log lines (ROADMAP section 11). 1.3 keeps the lines in
// memory for error messages; 1.4 writes them to the database and publishes them.

/** Longer lines are cut (ROADMAP section 11). */
export const MAX_LINE_LENGTH = 4096;

export type LineSink = (stream: LogStream, line: string) => void;

/** A masker, and the length of the longest secret it hides. */
export type Masker = ((line: string) => string) & { readonly longest: number };

/** Whole values shorter than this are not masked; masking "a" would star the whole log. */
const MIN_SECRET_LENGTH = 4;
/** Lines of a multi-line value are masked on their own from this length. */
const MIN_PART_LENGTH = 8;

/**
 * What to search for: every value, and every line of a multi-line value (a PEM key, a
 * JSON credential). Output is split into lines before it is masked, so no single line
 * would contain such a value whole.
 */
function searchTerms(secrets: Iterable<string>): string[] {
  const terms = new Set<string>();
  for (const secret of secrets) {
    if (secret.length >= MIN_SECRET_LENGTH) terms.add(secret);
    if (!/[\r\n]/.test(secret)) continue;
    for (const part of secret.split(/\r\n|\r|\n/)) {
      const trimmed = part.trim();
      if (trimmed.length >= MIN_PART_LENGTH) terms.add(trimmed);
    }
  }
  return [...terms];
}

/**
 * Masks known secrets in a line before anyone sees it: installation tokens, env values.
 * Longer secrets are replaced first, so one secret that contains another is masked whole.
 */
export function createMasker(secrets: Iterable<string>): Masker {
  const list = searchTerms(secrets).sort((a, b) => b.length - a.length);
  const mask = (line: string) => {
    let out = line;
    for (const secret of list) {
      if (out.includes(secret)) {
        out = out.split(secret).join("****");
      }
    }
    return out;
  };
  return Object.assign(mask, { longest: list[0]?.length ?? 0 });
}

const cutLine = (line: string) =>
  line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line;

/**
 * A forced split of an endless line keeps at least this many characters for the next
 * piece, and at least the longest secret, so a secret that straddles the split point is
 * still seen whole by the masker.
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
  mask: ((line: string) => string) | Masker = (line) => line,
) {
  const overlap = Math.max(SPLIT_OVERLAP, "longest" in mask ? mask.longest : 0);
  // Above the overlap, or the kept end alone would trigger the next split at once.
  const splitAt = Math.max(MAX_LINE_LENGTH * 4, overlap * 2);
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
    if (pending.length > splitAt) {
      out(pending);
      pending = pending.slice(-overlap);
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
