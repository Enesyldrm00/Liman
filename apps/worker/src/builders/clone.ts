import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { LineSink } from "../logs/lines.js";
import { createMasker, createTail } from "../logs/lines.js";
import { baseEnv, runProcess } from "../process.js";
import { AbortedError, StepError, abortReason } from "../pipeline/errors.js";

/** A full commit SHA: SHA-1 (40 hex) or SHA-256 (64 hex) repositories. */
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface CloneOptions {
  /** An empty directory; the checkout lands here. */
  readonly dir: string;
  /** e.g. `https://github.com/owner/name.git`. */
  readonly repoUrl: string;
  /** Installation token; sent as an HTTP header, never in the URL or an argument. */
  readonly token: string;
  readonly commitSha: string;
  readonly signal: AbortSignal;
  readonly log: LineSink;
  /** More values to mask besides the token (the app's env values), before lines are cut. */
  readonly maskSecrets?: readonly string[];
  /** Transports git may use (`GIT_ALLOW_PROTOCOL`). Production: https only. */
  readonly allowProtocols?: readonly string[];
  readonly git?: string;
}

/**
 * Env for git: no system or global config (nothing on the worker can change how git
 * behaves), no prompts, only the allowed protocols, and the token as an `extraHeader`
 * given through `GIT_CONFIG_*`. Environment variables do not show up in `ps` the way
 * arguments do, and git never prints them in errors, unlike a token in the remote URL
 * (ROADMAP section 20, pitfall 8). The header is scoped to the remote's origin, and
 * redirects are not followed at all (`http.followRedirects=false`): git's default would
 * follow them on the first request, and only curl's own rule would keep the header from
 * going to another host. A renamed repository needs no redirect, its name is looked up
 * by ID first.
 */
export function gitEnv(options: Pick<CloneOptions, "repoUrl" | "token" | "allowProtocols">) {
  const url = new URL(options.repoUrl);
  const basic = Buffer.from(`x-access-token:${options.token}`).toString("base64");
  return {
    env: {
      ...baseEnv(),
      // Git (also Git for Windows) reads "/dev/null" as an empty file.
      HOME: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: (options.allowProtocols ?? ["https"]).join(":"),
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `http.${url.origin}/.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
    },
    /** Both forms of the token, for masking. */
    secrets: [options.token, basic],
  };
}

/**
 * Shallow-fetches exactly `commitSha` into `dir` and checks it out (ROADMAP 1.3). Only that
 * commit is transferred (`--depth 1`), no tags, no submodules. GitHub serves any reachable
 * commit by SHA, so a branch that moved meanwhile does not change what is built. `.git` is
 * removed afterwards: it is not part of the build context. Output is masked before it
 * reaches `log`. Throws `StepError` on failure, `AbortedError` when `signal` is aborted.
 */
export async function cloneCommit(options: CloneOptions): Promise<void> {
  if (!COMMIT_SHA.test(options.commitSha)) {
    throw new StepError("Cannot clone: the commit is not a full SHA");
  }
  const git = options.git ?? "git";
  const { env, secrets } = gitEnv(options);
  const mask = createMasker([...secrets, ...(options.maskSecrets ?? [])]);
  const tail = createTail(10);

  const run = async (args: string[], what: string) => {
    const result = await runProcess(git, args, {
      env,
      signal: options.signal,
      mask,
      onLine: (stream, line) => {
        tail.push(line);
        options.log(stream, line);
      },
    });
    if (result.aborted || options.signal.aborted) {
      throw new AbortedError(abortReason(options.signal));
    }
    if (result.code !== 0) {
      throw new StepError(
        `Cloning failed: ${what} (exit code ${String(result.code)})\n${tail.text()}`,
      );
    }
  };

  await run(["init", "--quiet", options.dir], "git init");
  await run(
    [
      "-C",
      options.dir,
      "fetch",
      "--quiet",
      "--depth=1",
      "--no-tags",
      "--no-recurse-submodules",
      options.repoUrl,
      options.commitSha,
    ],
    "could not fetch the commit",
  );
  await run(
    ["-C", options.dir, "-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD"],
    "could not check out the commit",
  );
  await rm(join(options.dir, ".git"), { recursive: true, force: true });
}
