import { encryptionKeySchema } from "@liman/db";
import { privateKeyFileSchema } from "@liman/github";
import { intSchema, logLevelSchema, nodeEnvSchema, parseEnv, urlSchema } from "@liman/shared";
import type { KeyObject } from "node:crypto";
import { z } from "zod";

/**
 * Where images are pushed: `host[:port]`, e.g. `localhost:5000`. The host's Docker daemon
 * resolves it, not the worker container (ROADMAP section 5). No scheme and no path.
 */
const registryHostSchema = z
  .string()
  .regex(
    /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/,
    "Must be a registry host such as localhost:5000",
  );

// Variables the worker needs (ROADMAP section 15). Settings join this schema in the
// subsection that starts using them (deploy settings in 1.5).
const envSchema = z.object({
  NODE_ENV: nodeEnvSchema,
  LOG_LEVEL: logLevelSchema.default("info"),
  DATABASE_URL: urlSchema(["postgres:", "postgresql:"]),
  REDIS_URL: urlSchema(["redis:", "rediss:"]),
  // Decrypts env values: masked in build logs (1.4), given to app containers (1.5).
  LIMAN_ENCRYPTION_KEY: encryptionKeySchema,
  GITHUB_APP_ID: intSchema(1, Number.MAX_SAFE_INTEGER),
  GITHUB_APP_PRIVATE_KEY_PATH: privateKeyFileSchema,
  REGISTRY_HOST: registryHostSchema,
  WORKER_CONCURRENCY: intSchema(1, 16).default(2),
  BUILD_TIMEOUT_SECONDS: intSchema(30, 7200).default(600),
  // Phase 2 adds `buildah-job` and `kubernetes`.
  BUILDER: z.enum(["docker"]).default("docker"),
  DEPLOYER: z.enum(["docker"]).default("docker"),
});

export interface Config {
  readonly nodeEnv: z.infer<typeof nodeEnvSchema>;
  readonly logLevel: z.infer<typeof logLevelSchema>;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  /** Decrypts env values. Never logged; a KeyObject does not serialise its bytes. */
  readonly encryptionKey: KeyObject;
  readonly github: {
    readonly appId: number;
    /** Signs App JWTs. Never logged; a KeyObject does not serialise its key material. */
    readonly privateKey: KeyObject;
  };
  readonly registryHost: string;
  /** Jobs processed at the same time (ROADMAP section 9). */
  readonly concurrency: number;
  /** Clone + build + push together must finish within this (ROADMAP section 9). */
  readonly buildTimeoutSeconds: number;
  readonly builder: "docker";
  readonly deployer: "docker";
}

/** Reads and validates the environment once. Throws `EnvValidationError` on bad input. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = parseEnv(envSchema, env);
  return Object.freeze({
    nodeEnv: parsed.NODE_ENV,
    logLevel: parsed.LOG_LEVEL,
    databaseUrl: parsed.DATABASE_URL,
    redisUrl: parsed.REDIS_URL,
    encryptionKey: parsed.LIMAN_ENCRYPTION_KEY,
    github: Object.freeze({
      appId: parsed.GITHUB_APP_ID,
      privateKey: parsed.GITHUB_APP_PRIVATE_KEY_PATH,
    }),
    registryHost: parsed.REGISTRY_HOST,
    concurrency: parsed.WORKER_CONCURRENCY,
    buildTimeoutSeconds: parsed.BUILD_TIMEOUT_SECONDS,
    builder: parsed.BUILDER,
    deployer: parsed.DEPLOYER,
  });
}
