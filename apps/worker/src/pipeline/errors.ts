/**
 * A failure whose message is safe to store in `builds.error_message` and show in the panel:
 * written by Liman, with secrets already masked. Any other error is stored as a generic
 * message and only logged, because its text may come from a library and quote a token.
 */
export class StepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StepError";
  }
}

/** Why a running build was stopped from outside its own steps. */
export type AbortReason = "cancelled" | "timeout" | "shutdown";

/** Thrown by a step that noticed its signal was aborted. */
export class AbortedError extends Error {
  readonly reason: AbortReason;

  constructor(reason: AbortReason) {
    super(`build ${reason}`);
    this.name = "AbortedError";
    this.reason = reason;
  }
}

/** The abort reason carried by `signal`, or "shutdown" for a signal aborted without one. */
export function abortReason(signal: AbortSignal): AbortReason {
  const reason: unknown = signal.reason;
  return reason === "cancelled" || reason === "timeout" ? reason : "shutdown";
}

/** Throws {@link AbortedError} if `signal` is aborted. Called between steps. */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new AbortedError(abortReason(signal));
  }
}

/** Resolves after `ms`, or rejects with `AbortedError` as soon as `signal` is aborted. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new AbortedError(abortReason(signal)));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortedError(abortReason(signal)));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
