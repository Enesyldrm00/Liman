// Polling helpers. The e2e script watches the system from outside, the way a user would,
// so it waits for states instead of being told about them.

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class WaitTimeout extends Error {
  constructor(what: string, timeoutMs: number, last: string) {
    super(`Timed out after ${String(timeoutMs / 1000)} s waiting for ${what}; last seen: ${last}`);
    this.name = "WaitTimeout";
  }
}

/**
 * Calls `probe` every `intervalMs` until it returns a value other than undefined.
 * `describe` reports the last probe result in the timeout error. A probe that throws ends
 * the wait with that error.
 */
export async function waitFor<T, P>(options: {
  what: string;
  probe: () => Promise<{ done: T | undefined; seen: P }>;
  describe?: (seen: P) => string;
  timeoutMs: number;
  intervalMs?: number;
  now?: () => number;
}): Promise<T> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMs;
  for (;;) {
    const { done, seen } = await options.probe();
    if (done !== undefined) return done;
    if (now() >= deadline) {
      const last = options.describe ? options.describe(seen) : String(seen);
      throw new WaitTimeout(options.what, options.timeoutMs, last);
    }
    await sleep(options.intervalMs ?? 1000);
  }
}

/** Median of a non-empty list; the mean of the two middle values for an even count. */
export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("median of an empty list");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] ?? 0) + upper) / 2;
}
