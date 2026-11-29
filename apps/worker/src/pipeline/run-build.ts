import type { Database } from "@liman/db";
import { WORKER_CANCELLABLE_BUILD_STATUSES } from "@liman/shared";
import type { Logger } from "pino";
import type { Builder } from "../builders/builder.js";
import type { Deployer } from "../deployers/deployer.js";
import type { LineSink } from "../logs/lines.js";
import { AbortedError, StepError, abortReason, throwIfAborted } from "./errors.js";
import {
  advanceBuild,
  cancelBuild,
  claimBuild,
  failBuild,
  finishDeploy,
  heartbeat,
  startDeploy,
  type ActiveStage,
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
  cancelFlags: CancelFlags;
  builder: Builder;
  deployer: Deployer;
  logger: Logger;
  timing: PipelineTiming;
  /** Where build output goes. 1.4 writes it to the database; until then it is dropped. */
  buildLog?: (buildId: string) => LineSink;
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
  const { db, logger } = deps;
  const claimed = await claimBuild(db, buildId);
  if (!claimed) {
    logger.debug({ buildId }, "build is not queued any more, skipping");
    return "skipped";
  }
  const log = deps.buildLog?.(buildId) ?? (() => undefined);
  const buildLogger = logger.child({ buildId, appId: claimed.appId });
  buildLogger.info("build claimed");

  if (claimed.app.status === "deleting") {
    return (await cancelBuild(db, buildId, "cloning", APP_DELETING_MESSAGE)) ? "cancelled" : "lost";
  }
  if (claimed.installation.suspended) {
    return (await failBuild(db, buildId, "cloning", SUSPENDED_MESSAGE)) ? "failed" : "lost";
  }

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
        buildLogger.warn({ errorMessage: (error as Error).message }, "heartbeat failed");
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
    const deploymentId = await startDeploy(db, claimed, imageRef);
    if (deploymentId === null) throw new OwnershipLost();
    stage = "deploying";
    log("system", "▶ deploying");
    buildLogger.info({ imageRef, deploymentId }, "image pushed, deploying");

    await deps.deployer.deploy(
      {
        appId: claimed.appId,
        buildId,
        deploymentId,
        imageRef,
        port: claimed.app.port,
        healthPath: claimed.app.healthPath,
      },
      { signal: AbortSignal.any([shutdown, lostController.signal]), log },
    );
    if (!(await finishDeploy(db, claimed, deploymentId))) throw new OwnershipLost();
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
    } else {
      buildLogger.error(
        { stage, errorName: (error as Error).name, errorMessage: (error as Error).message },
        "build failed with an unexpected error",
      );
      done = await failBuild(db, buildId, stage, INTERNAL_ERROR_MESSAGE);
      outcome = "failed";
    }
    buildLogger.info({ stage, outcome, recorded: done }, "build finished");
    return done ? outcome : "lost";
  }
}
