/**
 * DockerBuilder against the real Docker daemon and a registry container. The "GitHub"
 * repository is a local git directory and the token client is a fake, so no network is
 * needed. Images are built `FROM scratch`, so nothing is pulled from Docker Hub.
 */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { RepoTokens } from "@liman/github";
import { pino } from "pino";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AbortedError, StepError } from "../pipeline/errors.js";
import type { BuildHooks, BuildSpec } from "./builder.js";
import { LABEL_APP_ID, LABEL_BUILD_ID, createDockerBuilder } from "./docker.js";

const TOKEN = "ghs_DockerBuilderTestToken0001";
const APP_ID = "0b1e9f3a-6a51-4f7e-9d43-3f2c7f6f1a01";
const root = mkdtempSync(join(tmpdir(), "liman-docker-test-"));
const repoDir = join(root, "enes", "app.git");
/** Parent of the builder's per-build directories; must be empty after every build. */
const buildTmp = join(root, "work");
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
const docker = (...args: string[]) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let registry: StartedTestContainer;
let registryHost: string;

/** Commits the given files (null deletes) and returns the commit SHA. */
function commit(files: Record<string, string | null>, message: string): string {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) unlinkSync(join(repoDir, name));
    else writeFileSync(join(repoDir, name), content);
  }
  git("add", "--all");
  git("commit", "--quiet", "--allow-empty", "-m", message);
  return git("rev-parse", "HEAD");
}

const revoked: string[] = [];
const repoTokens: RepoTokens = {
  mint: () => Promise.resolve({ token: TOKEN, expiresAt: new Date(Date.now() + 3600_000) }),
  fullName: () => Promise.resolve("enes/app"),
  revoke: (token) => {
    revoked.push(token);
    return Promise.resolve();
  },
};

function hooks(signal: AbortSignal = new AbortController().signal) {
  const stages: string[] = [];
  const lines: string[] = [];
  const value: BuildHooks = {
    signal,
    enterStage: (stage) => {
      stages.push(stage);
      return Promise.resolve();
    },
    log: (_stream, line) => lines.push(line),
  };
  return { value, stages, lines };
}

const spec = (commitSha: string, buildId: string): BuildSpec => ({
  buildId,
  appId: APP_ID,
  commitSha,
  repo: { installationId: 1, repoId: 2 },
  maskSecrets: [],
});

beforeAll(async () => {
  registry = await new GenericContainer("registry:3.1.1")
    .withExposedPorts(5000)
    .withWaitStrategy(Wait.forHttp("/v2/", 5000))
    .start();
  // The daemon pushes; it allows plain http for `localhost` registries.
  registryHost = `localhost:${String(registry.getMappedPort(5000))}`;

  mkdirSync(repoDir, { recursive: true });
  mkdirSync(buildTmp);
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", repoDir]);
  git("config", "user.email", "test@liman.test");
  git("config", "user.name", "Liman Test");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
});

// ROADMAP 1.3: the clone directory is removed whatever happens (success, failure, cancel).
afterEach(() => {
  expect(readdirSync(buildTmp)).toEqual([]);
});

afterAll(async () => {
  rmSync(root, { recursive: true, force: true });
  await registry.stop();
});

function builder() {
  return createDockerBuilder({
    registryHost,
    repoTokens,
    logger: pino({ level: "silent" }),
    gitBaseUrl: pathToFileURL(root).href,
    gitProtocols: ["file"],
    tmpRoot: buildTmp,
  });
}

describe("DockerBuilder", () => {
  it("clones, builds, pushes and returns the digest reference", async () => {
    const sha = commit(
      { Dockerfile: "FROM scratch\nCOPY hello.txt /hello.txt\n", "hello.txt": "hi\n" },
      "good",
    );
    const buildId = "5d6f7a8b-0000-4000-8000-000000000001";
    const h = hooks();

    const imageRef = await builder().build(spec(sha, buildId), h.value);

    const repository = `${registryHost}/liman/app-${APP_ID}`;
    expect(imageRef).toMatch(new RegExp(`^${repository}@sha256:[0-9a-f]{64}$`));
    expect(h.stages).toEqual(["building", "pushing"]);
    expect(revoked).toContain(TOKEN);
    expect(h.lines.join("\n")).not.toContain(TOKEN);

    // The local tag is gone; the registry has the image, with Liman's labels.
    expect(() => docker("image", "inspect", `${repository}:${sha}`)).toThrow();
    docker("pull", "--quiet", imageRef);
    try {
      const labels = JSON.parse(
        docker("image", "inspect", "--format", "{{json .Config.Labels}}", imageRef),
      ) as Record<string, string>;
      expect(labels).toMatchObject({ [LABEL_APP_ID]: APP_ID, [LABEL_BUILD_ID]: buildId });
    } finally {
      docker("image", "rm", "--force", imageRef);
    }
  }, 120_000);

  it("fails in building when the Dockerfile does not build", async () => {
    const sha = commit({ Dockerfile: "FROM scratch\nRUN false\n" }, "broken");
    const h = hooks();
    const error = await builder()
      .build(spec(sha, "5d6f7a8b-0000-4000-8000-000000000002"), h.value)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StepError);
    expect((error as Error).message).toMatch(/^Image build failed \(exit code \d+\)/);
    expect(h.stages).toEqual(["building"]);
  }, 120_000);

  it("fails in cloning when there is no Dockerfile at the root", async () => {
    const sha = commit({ Dockerfile: null }, "no dockerfile");
    const h = hooks();
    const error = await builder()
      .build(spec(sha, "5d6f7a8b-0000-4000-8000-000000000003"), h.value)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StepError);
    expect((error as Error).message).toBe("No Dockerfile at the root of the repository");
    expect(h.stages).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a Dockerfile that is a symlink (it could point at a worker file)",
    async () => {
      symlinkSync("/etc/hostname", join(repoDir, "Dockerfile"));
      const sha = commit({}, "symlink");
      const error = await builder()
        .build(spec(sha, "5d6f7a8b-0000-4000-8000-000000000004"), hooks().value)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StepError);
      expect((error as Error).message).toMatch(/must be a regular file/);
      unlinkSync(join(repoDir, "Dockerfile"));
    },
  );

  it("stops when cancelled and still removes its directory", async () => {
    const sha = commit({ Dockerfile: "FROM scratch\nCOPY hello.txt /hello.txt\n" }, "cancel me");
    const controller = new AbortController();
    controller.abort("cancelled");
    const error = await builder()
      .build(spec(sha, "5d6f7a8b-0000-4000-8000-000000000005"), hooks(controller.signal).value)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AbortedError);
    expect((error as AbortedError).reason).toBe("cancelled");
  });

  it("prunes the build cache and old Liman images", async () => {
    await expect(builder().prune(new AbortController().signal)).resolves.toBeUndefined();
  }, 120_000);
});
