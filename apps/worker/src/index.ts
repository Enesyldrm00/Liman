import { createDb, createEnvCipher } from "@liman/db";
import { createRepoTokens } from "@liman/github";
import { EnvValidationError, PIPELINE_JOB_OPTIONS, PIPELINE_QUEUE } from "@liman/shared";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { createDockerBuilder } from "./builders/docker.js";
import { loadConfig, type Config } from "./config/index.js";
import { createDockerDeployer } from "./deployers/docker.js";
import { createCancelFlags } from "./jobs/cancel-flags.js";
import { startMaintenance, type PipelineQueue } from "./jobs/maintenance.js";
import { startPipelineWorker } from "./jobs/processor.js";
import { reconcileApps } from "./jobs/reconcile.js";
import { createLogger } from "./logger.js";
import { createBuildLogs } from "./logs/writer.js";
import { DEFAULT_TIMING } from "./pipeline/run-build.js";

function readConfig(): Config {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      // No logger yet: the log level itself comes from the config.
      process.stderr.write(`worker: ${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}

const config = readConfig();
const logger = createLogger(config);

// Driver errors can carry connection details, so only messages are logged.
const dbClient = createDb(config.databaseUrl, {
  onError: (error) => {
    logger.error({ errorMessage: error.message }, "database idle connection error");
  },
});
const redis = new Redis(config.redisUrl);
redis.on("error", (error: Error) => {
  logger.error({ errorMessage: error.message }, "redis connection error");
});
// BullMQ workers block on Redis and need `maxRetriesPerRequest: null`.
const connection = { url: config.redisUrl, maxRetriesPerRequest: null };
const queue: PipelineQueue = new Queue(PIPELINE_QUEUE, {
  connection,
  defaultJobOptions: PIPELINE_JOB_OPTIONS,
});

const builder = createDockerBuilder({
  registryHost: config.registryHost,
  repoTokens: createRepoTokens(config.github),
  logger,
});

const deployer = createDockerDeployer({
  logger,
  dynamicDir: config.deploy.traefikDynamicDir,
  baseDomain: config.deploy.baseDomain,
  traefikApiUrl: config.deploy.traefikApiUrl,
  memoryMb: config.deploy.memoryMb,
  cpus: config.deploy.cpus,
  healthTimeoutMs: config.deploy.healthTimeoutSeconds * 1000,
});

const worker = startPipelineWorker({
  connection,
  concurrency: config.concurrency,
  logger,
  pipeline: {
    db: dbClient.db,
    pool: dbClient.pool,
    cancelFlags: createCancelFlags(redis),
    builder,
    deployer,
    logger,
    timing: { ...DEFAULT_TIMING, buildTimeoutMs: config.buildTimeoutSeconds * 1000 },
    envCipher: createEnvCipher(config.encryptionKey),
    buildLogs: createBuildLogs({ db: dbClient.db, publisher: redis, logger }),
  },
});

const stopMaintenance = startMaintenance({
  db: dbClient.db,
  pool: dbClient.pool,
  queue,
  builder,
  logger,
});

logger.info(
  { nodeEnv: config.nodeEnv, concurrency: config.concurrency, registry: config.registryHost },
  "worker started",
);

// Startup reconcile (ROADMAP section 9): runs once, beside the job processing; the per-app
// deploy lock keeps it away from deploys that are under way.
reconcileApps({
  db: dbClient.db,
  pool: dbClient.pool,
  deployer,
  envCipher: createEnvCipher(config.encryptionKey),
  logger,
})
  .then((summary) => {
    logger.info(summary, "startup reconcile done");
  })
  .catch((error: unknown) => {
    logger.error({ errorMessage: (error as Error).message }, "startup reconcile failed");
  });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutting down: no new jobs, waiting for running builds");
  try {
    // Stop taking jobs first; the grace period for running builds starts now (ROADMAP
    // section 9). Maintenance stops alongside: a running prune is aborted.
    await Promise.all([worker.close(), stopMaintenance()]);
    await Promise.allSettled([queue.close(), redis.quit(), dbClient.close()]);
    logger.info("worker stopped");
    process.exit(0);
  } catch (error) {
    logger.error({ errorMessage: (error as Error).message }, "shutdown failed");
    process.exit(1);
  }
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
