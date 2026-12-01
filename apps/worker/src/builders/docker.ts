import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubApiError, type RepoTokens } from "@liman/github";
import type { Logger } from "pino";
import { createMasker, createTail } from "../logs/lines.js";
import { AbortedError, StepError, abortReason, throwIfAborted } from "../pipeline/errors.js";
import { baseEnv, runProcess } from "../process.js";
import { imageRepository, type BuildHooks, type BuildSpec, type Builder } from "./builder.js";
import { cloneCommit } from "./clone.js";

/** Labels on every image Liman builds (ROADMAP 1.3); the periodic prune selects by them. */
export const LABEL_APP_ID = "liman.app-id";
export const LABEL_BUILD_ID = "liman.build-id";

/** Build cache and unused Liman images older than this are removed by `prune`. */
export const PRUNE_OLDER_THAN = "1h";

const DIGEST = /\bdigest: (sha256:[0-9a-f]{64})\b/;

export interface DockerBuilderOptions {
  registryHost: string;
  repoTokens: RepoTokens;
  logger: Logger;
  /** Where repositories are cloned from; tests use a local `file://` directory. */
  gitBaseUrl?: string;
  /** Transports git may use; https only unless a test needs `file`. */
  gitProtocols?: readonly string[];
  docker?: string;
  /** Parent of the per-build temporary directories. */
  tmpRoot?: string;
}

/**
 * The docker CLI's environment: PATH, a HOME for its config, and the daemon address if one
 * is set. Nothing else from the worker (database URL, App settings) reaches it.
 */
function dockerEnv(): Record<string, string> {
  const env = baseEnv();
  for (const name of ["HOME", "DOCKER_HOST", "DOCKER_CONFIG", "USERPROFILE"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  // BuildKit: smaller, plain progress lines and a cancelled client stops the build.
  env.DOCKER_BUILDKIT = "1";
  return env;
}

/**
 * Phase 1 builder: git + docker CLI on the host's daemon through the mounted socket
 * (ADR-0006). Every build gets its own temporary directory, removed whatever happens. The
 * image is built from the repository's root `Dockerfile` without cache (no build cache,
 * ROADMAP section 2), pushed, and removed locally once the registry has it.
 */
export function createDockerBuilder(options: DockerBuilderOptions): Builder {
  const docker = options.docker ?? "docker";
  const gitBaseUrl = options.gitBaseUrl ?? "https://github.com";
  const env = dockerEnv();

  /** Runs docker; non-zero exit → StepError with the last lines of output. */
  async function run(
    args: string[],
    hooks: Pick<BuildHooks, "signal" | "log">,
    mask: (line: string) => string,
    failure: string,
    onLine?: (line: string) => void,
  ): Promise<void> {
    const tail = createTail(15);
    const result = await runProcess(docker, args, {
      env,
      signal: hooks.signal,
      mask,
      onLine: (stream, line) => {
        tail.push(line);
        onLine?.(line);
        hooks.log(stream, line);
      },
    });
    if (result.aborted || hooks.signal.aborted) {
      throw new AbortedError(abortReason(hooks.signal));
    }
    if (result.code !== 0) {
      throw new StepError(`${failure} (exit code ${String(result.code)})\n${tail.text()}`);
    }
  }

  async function clone(
    spec: BuildSpec,
    dir: string,
    hooks: BuildHooks,
  ): Promise<(line: string) => string> {
    let token: string;
    try {
      ({ token } = await options.repoTokens.mint(spec.repo.installationId, spec.repo.repoId));
    } catch (error) {
      throw githubStepError(error, "Could not get access to the repository");
    }
    const mask = createMasker([token, ...spec.maskSecrets]);
    try {
      let fullName: string;
      try {
        fullName = await options.repoTokens.fullName(token, spec.repo.repoId);
      } catch (error) {
        throw githubStepError(error, "Could not look up the repository");
      }
      hooks.log("system", `Fetching ${fullName}@${spec.commitSha}`);
      await cloneCommit({
        dir,
        repoUrl: `${gitBaseUrl}/${fullName}.git`,
        token,
        commitSha: spec.commitSha,
        signal: hooks.signal,
        log: hooks.log,
        maskSecrets: spec.maskSecrets,
        ...(options.gitProtocols ? { allowProtocols: options.gitProtocols } : {}),
      });
    } finally {
      // The token is only needed for the fetch. If revoking fails it still expires within
      // an hour, so the build goes on.
      options.repoTokens.revoke(token).catch((error: unknown) => {
        options.logger.warn(
          {
            buildId: spec.buildId,
            reason: error instanceof GitHubApiError ? error.reason : "unknown",
          },
          "could not revoke the clone token",
        );
      });
    }
    return mask;
  }

  return {
    async build(spec, hooks) {
      const repository = imageRepository(options.registryHost, spec.appId);
      const tag = `${repository}:${spec.commitSha}`;
      const work = await mkdtemp(join(options.tmpRoot ?? tmpdir(), "liman-build-"));
      const src = join(work, "src");
      let built = false;
      try {
        hooks.log("system", "▶ Cloning");
        await mkdir(src);
        const mask = await clone(spec, src, hooks);

        throwIfAborted(hooks.signal);
        // lstat, not stat: a `Dockerfile` symlink could point at a file of the worker (the
        // App's private key) and the docker CLI would read it and echo it in parse errors.
        const dockerfile = await lstat(join(src, "Dockerfile")).catch(() => null);
        if (!dockerfile?.isFile()) {
          throw new StepError(
            dockerfile?.isSymbolicLink()
              ? "The Dockerfile at the root of the repository must be a regular file, not a symlink"
              : "No Dockerfile at the root of the repository",
          );
        }

        await hooks.enterStage("building");
        hooks.log("system", "▶ Building image");
        built = true;
        await run(
          [
            "build",
            "--no-cache",
            "--progress=plain",
            "--label",
            `${LABEL_APP_ID}=${spec.appId}`,
            "--label",
            `${LABEL_BUILD_ID}=${spec.buildId}`,
            "--tag",
            tag,
            // The context's own `Dockerfile`; `--file` could name a path outside it.
            src,
          ],
          hooks,
          mask,
          "Image build failed",
        );

        await hooks.enterStage("pushing");
        hooks.log("system", "▶ Pushing image");
        let digest: string | undefined;
        await run(["push", tag], hooks, mask, "Image push failed", (line) => {
          digest = DIGEST.exec(line)?.[1] ?? digest;
        });
        digest ??= await repoDigest(tag, repository, hooks);
        hooks.log("system", `Pushed ${repository}@${digest}`);
        return `${repository}@${digest}`;
      } finally {
        await rm(work, { recursive: true, force: true }).catch((error: unknown) => {
          options.logger.error(
            { buildId: spec.buildId, errorMessage: (error as Error).message },
            "could not remove the build directory",
          );
        });
        if (built) {
          // The registry has the image (or the build failed); the local copy only uses disk.
          await runProcess(docker, ["image", "rm", "--force", tag], {
            env,
            signal: new AbortController().signal,
            onLine: () => undefined,
          }).catch(() => undefined);
        }
      }
    },

    async prune(signal) {
      const quiet = {
        env,
        signal: AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]),
        onLine: () => undefined,
      };
      for (const args of [
        ["builder", "prune", "--force", "--filter", `until=${PRUNE_OLDER_THAN}`],
        [
          "image",
          "prune",
          "--all",
          "--force",
          "--filter",
          `label=${LABEL_APP_ID}`,
          "--filter",
          `until=${PRUNE_OLDER_THAN}`,
        ],
      ]) {
        const result = await runProcess(docker, args, quiet);
        if (result.aborted) {
          throw new Error(`docker ${args.slice(0, 2).join(" ")} stopped`);
        }
        if (result.code !== 0) {
          throw new Error(
            `docker ${args.slice(0, 2).join(" ")} exited with ${String(result.code)}`,
          );
        }
      }
    },
  };

  /** Fallback when `docker push` printed no digest: ask the daemon for the repo digest. */
  async function repoDigest(tag: string, repository: string, hooks: BuildHooks): Promise<string> {
    let output = "";
    await run(
      ["image", "inspect", "--format", "{{json .RepoDigests}}", tag],
      hooks,
      (line) => line,
      "Could not read the pushed image's digest",
      (line) => {
        output += line;
      },
    );
    const digests = JSON.parse(output || "[]") as unknown;
    const match = Array.isArray(digests)
      ? digests.find((d): d is string => typeof d === "string" && d.startsWith(`${repository}@`))
      : undefined;
    const digest = match?.slice(repository.length + 1);
    if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
      throw new StepError("Could not read the pushed image's digest");
    }
    return digest;
  }
}

/** A GitHub failure as a user-facing message; the reason is a short code, safe to show. */
function githubStepError(error: unknown, what: string): Error {
  if (error instanceof GitHubApiError) {
    const hint =
      error.status === 404 || error.status === 422
        ? " (is the repository still part of the App's installation?)"
        : "";
    return new StepError(`${what}: GitHub ${error.reason}${hint}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}
