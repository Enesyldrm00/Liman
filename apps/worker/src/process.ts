import { spawn } from "node:child_process";
import type { LogStream } from "@liman/shared";
import { createLineSplitter } from "./logs/lines.js";

/** After SIGTERM, a process tree gets this long before SIGKILL. */
export const KILL_GRACE_MS = 5_000;

export interface RunOptions {
  cwd?: string;
  /**
   * The complete environment of the child. The worker's own `process.env` is never passed
   * on: it holds the database URL and the App's settings, and a build must not see them.
   */
  env: Record<string, string>;
  /** Aborting it kills the whole process tree (ROADMAP section 9). */
  signal: AbortSignal;
  /** Every output line, already split, masked and cut. */
  onLine: (stream: Extract<LogStream, "stdout" | "stderr">, line: string) => void;
  /** Hides known secrets; applied to whole lines before they are cut (see lines.ts). */
  mask?: (line: string) => string;
}

export interface RunResult {
  /** Exit code, or null when the process was ended by a signal. */
  readonly code: number | null;
  /** True when the run was stopped because `signal` was aborted. */
  readonly aborted: boolean;
}

/**
 * The environment every child gets: just enough to find binaries. Callers add what their
 * tool needs (HOME, DOCKER_HOST, ...).
 */
export function baseEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  // Windows (local test runs) cannot start processes, or find docker CLI plugins, without
  // these. None of them are set in the Linux container.
  for (const name of [
    "SystemRoot",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "ProgramFiles",
    "ProgramData",
    "APPDATA",
    "LOCALAPPDATA",
  ]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * Runs `command` without a shell, so arguments are never interpreted. On Linux the child
 * leads its own process group (`detached`), and stopping it signals the whole group:
 * `docker build` and `git fetch` start helpers of their own, and killing only the parent
 * would leave them running. Resolves when the child exits; never rejects for a non-zero
 * exit code, only when the command cannot be started at all.
 */
export function runProcess(command: string, args: readonly string[], options: RunOptions) {
  return new Promise<RunResult>((resolve, reject) => {
    const group = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: group,
      windowsHide: true,
    });

    const stdout = createLineSplitter((line) => {
      options.onLine("stdout", line);
    }, options.mask);
    const stderr = createLineSplitter((line) => {
      options.onLine("stderr", line);
    }, options.mask);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.write(chunk);
    });

    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    const send = (sig: NodeJS.Signals) => {
      try {
        if (group && child.pid !== undefined) {
          process.kill(-child.pid, sig);
        } else if (child.pid !== undefined) {
          // Windows (local test runs only) has no process groups; taskkill /T ends the tree.
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          }).on("error", () => undefined);
        }
      } catch {
        // Already gone.
      }
    };
    const stop = () => {
      aborted = true;
      send("SIGTERM");
      killTimer = setTimeout(() => {
        send("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref();
    };
    if (options.signal.aborted) {
      stop();
    } else {
      options.signal.addEventListener("abort", stop, { once: true });
    }

    child.once("error", (error) => {
      options.signal.removeEventListener("abort", stop);
      clearTimeout(killTimer);
      reject(error);
    });
    child.once("close", (code) => {
      options.signal.removeEventListener("abort", stop);
      clearTimeout(killTimer);
      stdout.flush();
      stderr.flush();
      resolve({ code, aborted });
    });
  });
}
