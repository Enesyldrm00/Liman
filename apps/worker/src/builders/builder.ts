import type { LineSink } from "../logs/lines.js";

// The worker talks to builders only through this interface (ROADMAP section 5). Phase 1
// uses the docker CLI (DockerBuilder); Phase 2 swaps in a Buildah Job without touching the
// pipeline (ADR-0010). Tests use FakeBuilder.

export interface BuildSpec {
  readonly buildId: string;
  readonly appId: string;
  /** The exact commit to build; never a branch name, which could move meanwhile. */
  readonly commitSha: string;
  readonly repo: {
    /** GitHub's installation ID; tokens are minted for it. */
    readonly installationId: number;
    /** Stable repository ID; the name is looked up at build time (it can change). */
    readonly repoId: number;
  };
  /**
   * Values to mask in the output besides the builder's own tokens: the app's env values.
   * Masked before a long line is cut, so a value on the cut point is not half shown.
   */
  readonly maskSecrets: readonly string[];
}

export interface BuildHooks {
  /** Aborted on cancel, timeout or shutdown; the builder stops its subprocesses. */
  readonly signal: AbortSignal;
  /**
   * Called when the builder moves on to `building`, then `pushing`. It makes the conditional
   * transition and throws if the build was taken away meanwhile (cancelled, reaped), so the
   * builder stops there.
   */
  enterStage(stage: "building" | "pushing"): Promise<void>;
  /** Build output, one line at a time; secrets the builder knows are masked already. */
  readonly log: LineSink;
}

export interface Builder {
  /**
   * Clones `spec.commitSha`, builds the image and pushes it. Starts in `cloning`. Resolves
   * with the pushed image's digest reference (`<registry>/liman/app-<id>@sha256:…`).
   * Fails with `StepError` for failures the user should see (clone failed, Dockerfile
   * missing, build failed), or with `AbortedError` once `hooks.signal` is aborted.
   */
  build(spec: BuildSpec, hooks: BuildHooks): Promise<string>;
  /**
   * Frees disk the builder leaves behind (build cache, old images). Run periodically;
   * aborting `signal` (worker shutdown) stops it.
   */
  prune(signal: AbortSignal): Promise<void>;
}

/** Image name without tag or digest (ROADMAP 1.3): `<registry>/liman/app-<appId>`. */
export const imageRepository = (registryHost: string, appId: string) =>
  `${registryHost}/liman/app-${appId}`;
