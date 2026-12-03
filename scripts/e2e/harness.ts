import { randomBytes } from "node:crypto";
import {
  isTerminalBuildStatus,
  type App,
  type AppPage,
  type Build,
  type Deployment,
} from "@liman/shared";
import { z } from "zod";
import { isTransientError, LimanApi } from "./api.js";
import type { E2eConfig } from "./config.js";
import { request } from "./http.js";
import { resolveScenarioCommits, type ScenarioCommits, type ScenarioTag } from "./tags.js";
import { waitFor } from "./wait.js";
import { sendPush, type PushTarget } from "./webhook.js";

// What every e2e run needs: the sample repository as Liman sees it, a scratch app of its
// own, signed pushes for the scenario tags, and ways to watch builds and the live version.

/** The sample app listens on this port and answers its health check here (its README). */
const SAMPLE_PORT = 3000;
const SAMPLE_HEALTH_PATH = "/healthz";

/**
 * Longer than the worker can take, so the worker decides a slow build, not the script:
 * BUILD_TIMEOUT_SECONDS (600) for clone, build and push, plus up to 60 s of health check.
 */
export const BUILD_TIMEOUT_MS = 12 * 60_000;
/** Liman's own health check gives up after 60 s; a deploy finishes well within this. */
export const RELEASE_TIMEOUT_MS = 3 * 60_000;

export interface Harness {
  config: E2eConfig;
  api: LimanApi;
  target: Omit<PushTarget, "branch">;
  /** Liman's installation ID (UUID) and the repository, for creating apps. */
  installationRef: string;
  repoFullName: string;
  branch: string;
  commits: ScenarioCommits;
}

export async function prepare(config: E2eConfig): Promise<Harness> {
  const { branch } = config;
  const api = new LimanApi(config);
  const me = await api.me().catch((error: unknown) => {
    throw new Error(
      `Cannot reach the API as a signed-in user (${String(error)}). Is the stack up, and is ` +
        "E2E_SESSION a current liman_session cookie?",
    );
  });
  console.log(`signed in as ${me.login}`);

  let found: { installationRef: string; installationId: number; repoId: number } | undefined;
  for (const installation of await api.installations()) {
    if (installation.suspended) continue;
    const repo = (await api.repos(installation.id)).find(
      (r) => r.fullName.toLowerCase() === config.sampleRepo.toLowerCase(),
    );
    if (repo) {
      found = {
        installationRef: installation.id,
        installationId: installation.installationId,
        repoId: repo.id,
      };
      break;
    }
  }
  if (!found) {
    throw new Error(`${config.sampleRepo} is not in any of your Liman installations`);
  }

  await refuseSharedBranch(api, found.repoId, branch);

  const commits = await resolveScenarioCommits(config.sampleRepo);
  return {
    config,
    api,
    target: { repoId: found.repoId, installationId: found.installationId },
    installationRef: found.installationRef,
    repoFullName: config.sampleRepo,
    branch,
    commits,
  };
}

/**
 * Every app on the same repository and branch gets a build per push (ROADMAP section 8,
 * scenario 9), so a broken scenario commit would also be built for someone's real app.
 * The script runs only when its scratch apps are alone on the branch.
 */
async function refuseSharedBranch(api: LimanApi, repoId: number, branch: string): Promise<void> {
  const others = (await listApps(api)).filter(
    (a) => a.repoId === repoId && a.branch === branch && !a.subdomain.startsWith("e2e-"),
  );
  if (others.length > 0) {
    throw new Error(
      `App ${others.map((a) => a.subdomain).join(", ")} also deploys branch "${branch}" of ` +
        "this repository and would build every scenario commit. Use another E2E_BRANCH.",
    );
  }
}

async function listApps(api: LimanApi): Promise<App[]> {
  const all: App[] = [];
  let cursor: string | null = null;
  do {
    const page: AppPage = await api.listApps(cursor);
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return all;
}

/** A fresh app per run: the replay guard builds a commit once per app (1.2). */
export async function createScratchApp(h: Harness, label: string): Promise<App> {
  const id = randomBytes(3).toString("hex");
  const app = await h.api.createApp({
    name: `e2e ${label} ${id}`,
    subdomain: `e2e-${id}`,
    installationId: h.installationRef,
    repoId: h.target.repoId,
    branch: h.branch,
    port: SAMPLE_PORT,
    healthPath: SAMPLE_HEALTH_PATH,
  });
  console.log(`  app ${app.subdomain} created (${app.url})`);
  return app;
}

export async function deleteScratchApp(h: Harness, app: App): Promise<void> {
  try {
    await h.api.deleteApp(app.id);
    console.log(`  app ${app.subdomain} deleted (cleanup-app queued)`);
  } catch (error) {
    console.error(`  could not delete ${app.subdomain}: ${String(error)}`);
  }
}

/** Sends a signed push of the scenario tag's commit to the app's branch. */
export async function push(h: Harness, tag: ScenarioTag): Promise<void> {
  const delivery = await sendPush({
    webhookUrl: h.config.webhookUrl,
    secret: h.config.webhookSecret,
    target: { ...h.target, branch: h.branch },
    commitSha: h.commits[tag],
    message: `liman-e2e: ${tag}`,
  });
  const answer = pushAnswerSchema.safeParse(safeJson(delivery.body));
  // One build for the one app on this branch. "already_built" (the replay guard) or a 202
  // "ignored" would otherwise only show up as a timeout minutes later.
  if (delivery.status !== 200 || !answer.success || answer.data.builds !== 1) {
    throw new Error(
      `push ${tag}: expected one queued build, got HTTP ${String(delivery.status)} ${delivery.body}`,
    );
  }
}

const pushAnswerSchema = z.object({ status: z.string(), builds: z.number() });

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The app's push build of a scenario commit, once it has a final status. */
export function waitForBuild(h: Harness, app: App, tag: ScenarioTag): Promise<Build> {
  const sha = h.commits[tag];
  return waitFor({
    what: `the build of ${tag}`,
    timeoutMs: BUILD_TIMEOUT_MS,
    transient: isTransientError,
    probe: async () => {
      const build = (await h.api.builds(app.id)).find((b) => b.commitSha === sha);
      return {
        done: build && isTerminalBuildStatus(build.status) ? build : undefined,
        seen: build,
      };
    },
    describe: (build) => (build ? describeBuild(build) : "no build yet"),
  });
}

/** Status for the console; only the first line of an error (the rest is the build log). */
/** A build by ID, once it has a final status. */
export function waitForBuildId(h: Harness, buildId: string): Promise<Build> {
  return waitFor({
    what: `build ${buildId}`,
    timeoutMs: BUILD_TIMEOUT_MS,
    transient: isTransientError,
    probe: async () => {
      const build = await h.api.build(buildId);
      return { done: isTerminalBuildStatus(build.status) ? build : undefined, seen: build };
    },
    describe: (build) => describeBuild(build),
  });
}

export function describeBuild(build: Build): string {
  if (build.status !== "failed") return build.status;
  const firstLine = build.errorMessage?.split("\n", 1)[0] ?? "";
  return `failed (${build.failedStage ?? "?"}): ${firstLine}`;
}

const releaseSchema = z.object({ release: z.string() });

/** The `release` the app's `/` reports right now, or null when it does not answer. */
export async function liveRelease(app: App): Promise<string | null> {
  try {
    const res = await request(app.url, { timeoutMs: 5_000 });
    if (res.status !== 200) return null;
    const parsed = releaseSchema.safeParse(JSON.parse(res.body));
    return parsed.success ? parsed.data.release : null;
  } catch {
    return null;
  }
}

/** Waits until the app answers with any release; returns it. */
export function waitForAnyRelease(app: App): Promise<string> {
  return waitFor({
    what: `${app.subdomain} to answer`,
    timeoutMs: RELEASE_TIMEOUT_MS,
    intervalMs: 500,
    probe: async () => {
      const seen = await liveRelease(app);
      return { done: seen ?? undefined, seen };
    },
  });
}

export function waitForRelease(
  app: App,
  release: string,
  options: { intervalMs?: number } = {},
): Promise<true> {
  return waitFor({
    what: `${app.subdomain} to serve release ${release}`,
    timeoutMs: RELEASE_TIMEOUT_MS,
    intervalMs: options.intervalMs ?? 500,
    probe: async () => {
      const seen = await liveRelease(app);
      return { done: seen === release ? true : undefined, seen };
    },
    describe: (seen) => (seen === null ? "no answer" : `release ${seen}`),
  });
}

export async function activeDeployment(h: Harness, app: App): Promise<Deployment | undefined> {
  return (await h.api.deployments(app.id)).find((d) => d.status === "active");
}

export function waitForDeployment(h: Harness, app: App, deploymentId: string): Promise<Deployment> {
  return waitFor({
    what: `deployment ${deploymentId} to finish`,
    timeoutMs: RELEASE_TIMEOUT_MS,
    transient: isTransientError,
    probe: async () => {
      const d = (await h.api.deployments(app.id)).find((x) => x.id === deploymentId);
      return { done: d && d.status !== "pending" ? d : undefined, seen: d?.status };
    },
    describe: (status) => status ?? "not listed",
  });
}
