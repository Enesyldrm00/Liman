import { createDb, createEnvCipher } from "@liman/db";
import { EnvValidationError } from "@liman/shared";
import { createApp } from "./app.js";
import { createGitHubAuth } from "./auth/github.js";
import { createSessionStore } from "./auth/sessions.js";
import { loadConfig, type Config } from "./config/index.js";
import { createGitHubApp } from "@liman/github";
import { createLogger } from "./logger.js";
import { createLogHub } from "./logs/hub.js";
import { createPipelineQueue } from "./queue.js";
import { createRedis } from "./redis.js";
import { apiRoutes } from "./routes/index.js";

function readConfig(): Config {
  try {
    return loadConfig();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      // No logger yet: the log level itself comes from the config.
      process.stderr.write(`api: ${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}

const config = readConfig();
const logger = createLogger(config);

// Driver errors can carry connection details, so only the message is logged.
const dbClient = createDb(config.databaseUrl, {
  onError: (error) => {
    logger.error({ errorMessage: error.message }, "database idle connection error");
  },
});
const redis = createRedis(config.redisUrl);
redis.on("error", (error: Error) => {
  logger.error({ errorMessage: error.message }, "redis connection error");
});

const pipeline = createPipelineQueue(config.redisUrl);

// A second connection: a Redis connection in subscriber mode cannot run other commands.
// One per process, shared by every live log stream (ROADMAP section 11).
const subscriber = createRedis(config.redisUrl);
subscriber.on("error", (error: Error) => {
  logger.error({ errorMessage: error.message }, "redis subscriber connection error");
});
const logHub = createLogHub(subscriber, logger);
// Ends every open log stream on shutdown, also those polling without a subscription.
const closingStreams = new AbortController();

const app = createApp({
  logger,
  registerRoutes: apiRoutes({
    config,
    db: dbClient.db,
    redis,
    github: createGitHubAuth(config.github),
    githubApp: createGitHubApp(config.github),
    sessions: createSessionStore(dbClient.db, { ttlHours: config.sessionTtlHours }),
    envCipher: createEnvCipher(config.encryptionKey),
    pipeline,
    logHub,
    shutdown: closingStreams.signal,
  }),
});

const server = app.listen(config.port, "0.0.0.0", (error?: Error) => {
  if (error) {
    logger.fatal({ err: error }, "failed to start");
    process.exit(1);
  }
  logger.info({ port: config.port, nodeEnv: config.nodeEnv }, "api listening");
});

function shutdown(signal: string): void {
  logger.info({ signal }, "shutting down");
  // Open log streams would keep server.close() waiting; ending them makes the browsers
  // reconnect (to another instance, or to this one once it is back).
  closingStreams.abort();
  void logHub.close();
  server.close(() => {
    void Promise.allSettled([dbClient.close(), redis.quit(), pipeline.close()]).then(() =>
      process.exit(0),
    );
  });
}

process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});
process.on("SIGINT", () => {
  shutdown("SIGINT");
});
