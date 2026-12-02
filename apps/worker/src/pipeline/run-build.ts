import {
  EnvDecryptError,
  errorFields,
  type Database,
  type DbClient,
  type EnvCipher,
} from "@liman/db";
import { WORKER_CANCELLABLE_BUILD_STATUSES } from "@liman/shared";
import type { Logger } from "pino";
import type { Builder } from "../builders/builder.js";
import type { Deployer } from "../deployers/deployer.js";
import { discardBuildLogs, type BuildLogWriter, type BuildLogs } from "../logs/writer.js";
import { STALE_MESSAGE, runDeployStep } from "./deploy.js";
import { loadEnvSecrets } from "./env-secrets.js";
import { AbortedError, StepError, abortReason, throwIfAborted } from "./errors.js";
import {
  advanceBuild,
  cancelBuild,
  claimBuild,
  failBuild,
  finishDeploy,
  heartbeat,
  skipBuildDeploy,
  startDeploy,
  type ActiveStage,
  type ClaimedBuild,
} from "./transitions.js";

// The pipeline for one build (ROADMAP sections 8 and 9, ADR-0004, ADR-0005):
// claim → clone → build → push → deploy, one conditional transition per step. While it
// runs it sends heartbeats, polls the cancel flag once a second and enforces the timeout.

/** Reads the cancel flags the API writes (`liman:build:<id>:cancel`). */
export interface CancelFlags {
  isSet(buildId: string): Promise<boolean>;
}

export interface PipelineTiming {
  /** ROADMAP section 9: every 10 seconds. */
  heartbeatMs: number;
  /** ROADMAP section 9: at least once a second during long steps. */
  cancelPollMs: number;
  /** Clone + build + push together (`BUILD_TIMEOUT_SECONDS`). Deploy is not included. */
  buildTimeoutMs: number;
}

export const DEFAULT_TIMING: Omit<PipelineTiming, "buildTimeoutMs"> = {
  heartbeatMs: 10_000,
  cancelPollMs: 1_000,
};

export interface PipelineDeps {
  db: Database;
  /** For the per-app deploy lock (a session-level advisory lock needs its own connection). */
  pool: DbClient["pool"];
  cancelFlags: CancelFlags;
  builder: Builder;
  deployer: Deployer;
  logger: Logger;
  timing: PipelineTiming;
  /** Decrypts the app's env values, which are masked in the build log. */
  envCipher: EnvCipher;
  /** Where build output goes (ROADMAP section 11). Without it the output is dropped. */
  buildLogs?: BuildLogs;
}

export type BuildOutcome =
  /** Not queued any more (cancelled, or claimed elsewhere); nothing was done. */
  | "skipped"
  | "succeeded"
  | "failed"
  | "cancelled"
  /** Another party moved the build first (e.g. the reaper); this run stopped touching it. */
  | "lost";

export const CANCELLED_MESSAGE = "Cancelled: a newer push or the user stopped this build";
export const SHUTDOWN_MESSAGE = "worker shutdown";
export const APP_DELETING_MESSAGE = "Cancelled: the app is being deleted";
export const SUSPENDED_MESSAGE =
  "The GitHub App installation for this app is suspended or was removed";
export const ENV_DECRYPT_MESSAGE =
  "The app's env values could not be decrypted; LIMAN_ENCRYPTION_KEY may have changed";
export const INTERNAL_ERROR_MESSAGE = "Internal error in the worker; see the worker logs";
export const timeoutMessage = (seconds: number) =>
  `timeout: clone, build and push took longer than ${String(seconds)} seconds`;

/** The build left the state this run expected; someone else owns it now. */
class OwnershipLost extends Error {
  constructor() {
    super("build changed by someone else");
    this.name = "OwnershipLost";
  }
}

const cancellable: ReadonlySet<ActiveStage> = new Set(WORKER_CANCELLABLE_BUILD_STATUSES);

/**
 * Runs one build to a final state. `shutdown` is aborted when the worker gives up waiting
 * on shutdown (ROADMAP section 9); the build then fails with "worker shutdown". Never
 * throws for failures of the build itself; only for infrastructure errors while recording
 * the outcome (e.g. the database is gone), which BullMQ then records on the job.
 */
export async function runBuild(
  deps: PipelineDeps,
  buildId: string,
  shutdown: AbortSignal,
): Promise<BuildOutcome> {
  const claimed = await claimBuild(deps.db, buildId);
  if (!claimed) {
    deps.logger.debug({ buildId }, "build is not queued any more, skipping");
    return "skipped";
  }
  // Opened right after the claim and closed after the final status is written, on every
  // path: readers of the live log get their `end` message.
  const writer = (deps.buildLogs ?? discardBuildLogs).open(buildId);
  try {
    return await runClaimed(deps, claimed, writer, shutdown);
  } finally {
    await writer.close();
  }
}

async function runClaimed(
  deps: PipelineDeps,
  claimed: ClaimedBuild,
  writer: BuildLogWriter,
  shutdown: AbortSignal,
): Promise<BuildOutcome> {
  const { db, logger } = deps;
  const buildId = claimed.id;
  const log = writer.log;
  const buildLogger = logger.child({ buildId, appId: claimed.appId });
  buildLogger.info("build claimed");

  if (claimed.app.status === "deleting") {
    log("system", APP_DELETING_MESSAGE);
    return (await cancelBuild(db, buildId, "cloning", APP_DELETING_MESSAGE)) ? "cancelled" : "lost";
  }
  if (claimed.installation.suspended) {
    log("system", SUSPENDED_MESSAGE);
    return (await failBuild(db, buildId, "cloning", SUSPENDED_MESSAGE)) ? "failed" : "lost";
  }

  let maskSecrets: string[];
  try {
    maskSecrets = await loadEnvSecrets(db, deps.envCipher, claimed.appId);
  } catch (error) {
    // Recorded here, not left to the reaper: a database blip would otherwise keep the
    // build in `cloning` for a minute and then blame a lost worker.
    const message = error instanceof EnvDecryptError ? ENV_DECRYPT_MESSAGE : INTERNAL_ERROR_MESSAGE;
    buildLogger.error(errorFields(error), "could not read the app's env values");
    log("system", message);
    return (await failBuild(db, buildId, "cloning", message)) ? "failed" : "lost";
  }
  writer.addSecrets(maskSecrets);

  let stage: ActiveStage = "cloning";
  let lost = false;
  // Set once the image is pushed: from then on cancel and timeout no longer apply.
  let buildPhaseOver = false;
  // Set when this run has recorded its outcome; late heartbeat answers are ignored then.
  let finished = false;
  const controller = new AbortController();
  const signal = controller.signal;
  // Aborted when the heartbeat finds the build already final (reaped). The deployer gets it
  // too: a deploy must stop when the build is no longer ours, not only on shutdown.
  const lostController = new AbortController();
  const abort = (reason: "cancelled" | "timeout" | "shutdown") => {
    // A poll or timer that fires after the last checkpoint must not reach the deploy.
    if (buildPhaseOver && reason !== "shutdown") return;
    if (!signal.aborted) {
      buildLogger.info({ reason, stage }, "stopping build");
      controller.abort(reason);
    }
  };
  const onShutdown = () => {
    abort("shutdown");
  };
  shutdown.addEventListener("abort", onShutdown, { once: true });
  if (shutdown.aborted) onShutdown();

  // Heartbeat: keeps the reaper away. False means the build is final already (reaped).
  const beat = setInterval(() => {
    heartbeat(db, buildId)
      .then((alive) => {
        if (!alive && !finished) {
          lost = true;
          lostController.abort();
          abort("shutdown");
        }
      })
      .catch((error: unknown) => {
        buildLogger.warn(errorFields(error), "heartbeat failed");
      });
  }, deps.timing.heartbeatMs);

  // Cancel flag: the API sets it for builds past `queued` (scenario 2).
  let polling = false;
  const poll = setInterval(() => {
    if (polling || !cancellable.has(stage)) return;
    polling = true;
    deps.cancelFlags
      .isSet(buildId)
      .then((set) => {
        if (set && cancellable.has(stage)) abort("cancelled");
      })
      .catch((error: unknown) => {
        buildLogger.warn({ errorMessage: (error as Error).message }, "cancel flag check failed");
      })
      .finally(() => {
        polling = false;
      });
  }, deps.timing.cancelPollMs);

  // Timeout covers clone, build and push (ROADMAP section 9).
  const timeout = setTimeout(() => {
    abort("timeout");
  }, deps.timing.buildTimeoutMs);

  const stopBuildTimers = () => {
    clearInterval(poll);
    clearTimeout(timeout);
  };

  /**
   * Between steps: stop if aborted, or if the cancel flag is set. A Redis error here is
   * only logged, like in the once-a-second poll: Redis is a signal, not the source of
   * truth (ADR-0005), and a short outage must not fail a healthy build.
   */
  const checkpoint = async () => {
    throwIfAborted(signal);
    if (cancellable.has(stage)) {
      try {
        if (await deps.cancelFlags.isSet(buildId)) abort("cancelled");
      } catch (error) {
        buildLogger.warn({ errorMessage: (error as Error).message }, "cancel flag check failed");
      }
    }
    throwIfAborted(signal);
  };

  try {
    const imageRef = await deps.builder.build(
      {
        buildId,
        appId: claimed.appId,
        commitSha: claimed.commitSha,
        repo: { installationId: claimed.installation.githubId, repoId: claimed.app.repoId },
        maskSecrets,
      },
      {
        signal,
        log,
        enterStage: async (next) => {
          await checkpoint();
          const from = stage;
          if (from !== "cloning" && from !== "building") throw new OwnershipLost();
          if (!(await advanceBuild(db, buildId, from, next))) throw new OwnershipLost();
          stage = next;
          log("system", `▶ ${next}`);
        },
      },
    );

    await checkpoint();
    // From here on the build is not cancelled and not timed out: a deploy runs to its end.
    buildPhaseOver = true;
    stopBuildTimers();
    const started = await startDeploy(db, claimed, imageRef);
    if (started.kind === "lost") throw new OwnershipLost();
    if (started.kind === "app_deleting") {
      log("system", APP_DELETING_MESSAGE);
      return (await cancelBuild(db, buildId, "pushing", APP_DELETING_MESSAGE))
        ? "cancelled"
        : "lost";
    }
    const { deploymentId } = started;
    stage = "deploying";
    log("system", "▶ deploying");
    buildLogger.info({ imageRef, deploymentId }, "image pushed, deploying");

    const deployed = await runDeployStep(
      deps,
      { appId: claimed.appId, buildId, deploymentId, imageRef },
      {
        signal: AbortSignal.any([shutdown, lostController.signal]),
        log,
        addSecrets: (values) => {
          writer.addSecrets(values);
        },
        finish: async () => {
          const done = await finishDeploy(db, claimed, deploymentId);
          // The build is final now: a heartbeat answering "not running" after this is
          // expected and must not abort the deploy step, which still releases its lock.
          if (done) finished = true;
          return done;
        },
      },
    );
    if (deployed === "lost") throw new OwnershipLost();
    if (deployed === "stale" || deployed === "app_deleting") {
      const message = deployed === "stale" ? STALE_MESSAGE : APP_DELETING_MESSAGE;
      log("system", message);
      buildLogger.info({ reason: deployed }, "deploy skipped");
      return (await skipBuildDeploy(db, buildId, message)) ? "cancelled" : "lost";
    }
    log("system", "✔ Build succeeded");
    buildLogger.info("build succeeded");
    return "succeeded";
  } catch (error) {
    return await settle(error);
  } finally {
    finished = true;
    clearInterval(beat);
    stopBuildTimers();
    shutdown.removeEventListener("abort", onShutdown);
  }

  async function settle(error: unknown): Promise<BuildOutcome> {
    if (lost || error instanceof OwnershipLost) {
      buildLogger.warn({ stage }, "build was changed by someone else; leaving it");
      return "lost";
    }
    // An aborted run counts as aborted even if the killed process surfaced as a plain
    // failure first (e.g. docker exiting non-zero because it was signalled).
    const reason =
      error instanceof AbortedError ? error.reason : signal.aborted ? abortReason(signal) : null;
    const deployShutdown = stage === "deploying" && shutdown.aborted;
    let done: boolean;
    let outcome: BuildOutcome;
    if (reason === "cancelled" && stage !== "deploying") {
      done = await cancelBuild(db, buildId, stage, CANCELLED_MESSAGE);
      outcome = "cancelled";
    } else if (reason === "timeout" && stage !== "deploying") {
      done = await failBuild(db, buildId, stage, timeoutMessage(deps.timing.buildTimeoutMs / 1000));
      outcome = "failed";
    } else if (reason === "shutdown" || deployShutdown) {
      done = await failBuild(db, buildId, stage, SHUTDOWN_MESSAGE);
      outcome = "failed";
    } else if (error instanceof StepError) {
      done = await failBuild(db, buildId, stage, error.message);
      outcome = "failed";
    } else if (error instanceof EnvDecryptError) {
      // The deploy reads the env again; the key can have changed since the claim.
      done = await failBuild(db, buildId, stage, ENV_DECRYPT_MESSAGE);
      outcome = "failed";
    } else {
      buildLogger.error({ stage, ...errorFields(error) }, "build failed with an unexpected error");
      done = await failBuild(db, buildId, stage, INTERNAL_ERROR_MESSAGE);
      outcome = "failed";
    }
    buildLogger.info({ stage, outcome, recorded: done }, "build finished");
    if (done) log("system", `✖ Build ${outcome} while ${stage}`);
    return done ? outcome : "lost";
  }
}
