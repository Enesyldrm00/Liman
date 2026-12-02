import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvValidationError } from "@liman/shared";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "./index.js";

const keyDir = mkdtempSync(join(tmpdir(), "liman-worker-config-"));
afterAll(() => {
  rmSync(keyDir, { recursive: true, force: true });
});

const keyPath = join(keyDir, "app.pem");
writeFileSync(
  keyPath,
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs1",
    format: "pem",
  }),
);

const validEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://liman:liman@postgres:5432/liman",
  REDIS_URL: "redis://redis:6379",
  LIMAN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  GITHUB_APP_ID: "123456",
  GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
  REGISTRY_HOST: "localhost:5000",
  LIMAN_BASE_DOMAIN: "localhost",
};

describe("loadConfig", () => {
  it("returns a frozen, typed config with defaults", () => {
    const config = loadConfig(validEnv);
    const { github, encryptionKey, ...rest } = config;
    expect(rest).toEqual({
      nodeEnv: "production",
      logLevel: "info",
      databaseUrl: validEnv.DATABASE_URL,
      redisUrl: validEnv.REDIS_URL,
      registryHost: "localhost:5000",
      concurrency: 2,
      buildTimeoutSeconds: 600,
      builder: "docker",
      deployer: "docker",
      deploy: {
        baseDomain: "localhost",
        healthTimeoutSeconds: 60,
        traefikDynamicDir: "/traefik/dynamic",
        traefikApiUrl: "http://traefik-internal:8080",
        memoryMb: 256,
        cpus: 0.5,
      },
    });
    expect(github.appId).toBe(123456);
    expect(encryptionKey.symmetricKeySize).toBe(32);
    expect(github.privateKey.asymmetricKeyType).toBe("rsa");
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(github)).toBe(true);
  });

  it("reads the worker settings", () => {
    const config = loadConfig({
      ...validEnv,
      WORKER_CONCURRENCY: "4",
      BUILD_TIMEOUT_SECONDS: "120",
      REGISTRY_HOST: "registry.example.com",
    });
    expect(config).toMatchObject({
      concurrency: 4,
      buildTimeoutSeconds: 120,
      registryHost: "registry.example.com",
    });
  });

  it("reads the deploy settings", () => {
    const config = loadConfig({
      ...validEnv,
      LIMAN_BASE_DOMAIN: "apps.example.com",
      DEPLOY_HEALTH_TIMEOUT_SECONDS: "90",
      TRAEFIK_DYNAMIC_DIR: "/srv/traefik/dynamic",
      TRAEFIK_API_URL: "http://traefik:8081",
      APP_DEFAULT_MEMORY_MB: "512",
      APP_DEFAULT_CPUS: "1.25",
    });
    expect(config.deploy).toEqual({
      baseDomain: "apps.example.com",
      healthTimeoutSeconds: 90,
      traefikDynamicDir: "/srv/traefik/dynamic",
      traefikApiUrl: "http://traefik:8081",
      memoryMb: 512,
      cpus: 1.25,
    });
  });

  it.each([
    ["APP_DEFAULT_CPUS", "1e3"],
    ["APP_DEFAULT_CPUS", "0"],
    ["APP_DEFAULT_MEMORY_MB", "8"],
    ["TRAEFIK_DYNAMIC_DIR", "traefik/dynamic"],
    ["LIMAN_BASE_DOMAIN", "http://example.com"],
    ["DEPLOY_HEALTH_TIMEOUT_SECONDS", "5"],
  ])("rejects %s=%s", (name, value) => {
    expect(() => loadConfig({ ...validEnv, [name]: value })).toThrow(EnvValidationError);
  });

  it.each([
    "NODE_ENV",
    "DATABASE_URL",
    "REDIS_URL",
    "LIMAN_ENCRYPTION_KEY",
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY_PATH",
    "REGISTRY_HOST",
    "LIMAN_BASE_DOMAIN",
  ])("fails when %s is missing", (name) => {
    const env = Object.fromEntries(Object.entries(validEnv).filter(([key]) => key !== name));
    expect(() => loadConfig(env)).toThrow(new RegExp(`${name}: Required`));
  });

  it.each([
    ["REDIS_URL", "localhost:6379"],
    ["LIMAN_ENCRYPTION_KEY", randomBytes(16).toString("base64")],
    ["REGISTRY_HOST", "http://localhost:5000"],
    ["REGISTRY_HOST", "localhost:5000/liman"],
    ["REGISTRY_HOST", "Registry:5000"],
    ["WORKER_CONCURRENCY", "0"],
    ["BUILD_TIMEOUT_SECONDS", "10"],
    ["BUILDER", "buildah-job"],
  ])("fails when %s is %s", (name, value) => {
    expect(() => loadConfig({ ...validEnv, [name]: value })).toThrow(EnvValidationError);
  });

  it("does not echo a bad encryption key", () => {
    const bad = randomBytes(16).toString("base64");
    expect(() => loadConfig({ ...validEnv, LIMAN_ENCRYPTION_KEY: bad })).toThrow(
      /LIMAN_ENCRYPTION_KEY/,
    );
    try {
      loadConfig({ ...validEnv, LIMAN_ENCRYPTION_KEY: bad });
    } catch (error) {
      expect((error as Error).message).not.toContain(bad);
    }
  });
});
