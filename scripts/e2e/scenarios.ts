import type { App } from "@liman/shared";
import {
  activeDeployment,
  createScratchApp,
  deleteScratchApp,
  describeBuild,
  liveRelease,
  push,
  waitForBuild,
  waitForDeployment,
  waitForRelease,
  type Harness,
} from "./harness.js";
import type { ScenarioTag } from "./tags.js";
import { sleep } from "./wait.js";

// The end-to-end flow of ROADMAP section 14 and the Phase 1 definition of done, against the
// running stack: real clones from GitHub, real image builds, real containers behind Traefik.
// Only the push itself is simulated (a signed fake webhook).

export class CheckFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckFailed";
  }
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new CheckFailed(message);
}

function step(title: string): void {
  console.log(`\n▸ ${title}`);
}

function ok(message: string): void {
  console.log(`  ✓ ${message}`);
}

/**
 * Asks the app for its release every `intervalMs` until stopped, so a failed deploy can be
 * shown to have cost no requests: the old version must answer every one of them.
 */
function watchRelease(app: App, intervalMs = 250) {
  const seen = new Map<string, number>();
  const state = { running: true };
  const loop = (async () => {
    while (state.running) {
      const release = (await liveRelease(app)) ?? "no answer";
      seen.set(release, (seen.get(release) ?? 0) + 1);
      await sleep(intervalMs);
    }
  })();
  return async () => {
    state.running = false;
    await loop;
    return seen;
  };
}

/** Pushes a commit that must not go live, and checks the old release served throughout. */
async function pushBroken(
  h: Harness,
  app: App,
  tag: ScenarioTag,
  expectedStage: "building" | "deploying",
  liveTag: ScenarioTag,
): Promise<void> {
  const before = await activeDeployment(h, app);
  const stop = watchRelease(app);
  await push(h, tag);
  const build = await waitForBuild(h, app, tag);
  const seen = await stop();

  check(
    build.status === "failed" && build.failedStage === expectedStage,
    `${tag}: expected failed (${expectedStage}), got ${describeBuild(build)}`,
  );
  ok(`build ${describeBuild(build)}`);

  const total = [...seen.values()].reduce((a, b) => a + b, 0);
  const served = seen.get(liveTag) ?? 0;
  check(
    served === total,
    `${tag}: the old release did not answer every request: ${JSON.stringify(Object.fromEntries(seen))}`,
  );
  ok(`${liveTag} answered ${String(served)}/${String(total)} requests during the attempt`);

  const after = await activeDeployment(h, app);
  check(
    after?.id === before?.id,
    `${tag}: the active deployment changed from ${before?.id ?? "none"} to ${after?.id ?? "none"}`,
  );
  ok("the active deployment did not change");
}

async function pushGood(h: Harness, app: App, tag: ScenarioTag) {
  await push(h, tag);
  const build = await waitForBuild(h, app, tag);
  check(build.status === "succeeded", `${tag}: expected succeeded, got ${describeBuild(build)}`);
  ok(`build succeeded`);
  await waitForRelease(app, tag);
  ok(`${app.url} serves release ${tag}`);
  const deployments = await h.api.deployments(app.id);
  const active = deployments.filter((d) => d.status === "active");
  check(
    active.length === 1 && active[0]?.buildId === build.id,
    `${tag}: expected one active deployment of this build, got ${String(active.length)}`,
  );
  ok("exactly one active deployment, of this build");
  return build;
}

/** Main flow: good → update → broken commits keep the old version → rollback. */
async function mainFlow(h: Harness, app: App): Promise<void> {
  step("good commit goes live");
  const good = await pushGood(h, app, "good");

  step("a second good commit replaces it");
  await pushGood(h, app, "good-next");

  step("a commit whose health check fails: the old version stays");
  await pushBroken(h, app, "bad-health", "deploying", "good-next");

  step("a commit that exits on start: the old version stays");
  await pushBroken(h, app, "crash", "deploying", "good-next");

  step("a commit whose build breaks: failed (building)");
  await pushBroken(h, app, "bad-build", "building", "good-next");

  step("rollback to the first good build");
  const requested = await h.api.createDeployment(app.id, { kind: "rollback", buildId: good.id });
  const done = await waitForDeployment(h, app, requested.id);
  check(done.status === "active", `rollback: expected active, got ${done.status}`);
  ok("rollback deployment is active");
  await waitForRelease(app, "good");
  ok(`${app.url} serves release good again`);
}

/** Two pushes back to back: only the second may ever go live (ROADMAP section 8, 1 and 2). */
async function quickPushes(h: Harness, app: App): Promise<void> {
  step("two pushes back to back: only the second goes live");
  await push(h, "good");
  await push(h, "good-next");
  const second = await waitForBuild(h, app, "good-next");
  check(second.status === "succeeded", `good-next: got ${describeBuild(second)}`);
  const first = await waitForBuild(h, app, "good");
  check(first.status === "cancelled", `good: expected cancelled, got ${describeBuild(first)}`);
  ok("first build cancelled, second succeeded");
  const deployed = (await h.api.deployments(app.id)).map((d) => d.buildId);
  check(!deployed.includes(first.id), "the cancelled build was deployed");
  ok("the first commit never had a deployment");
  await waitForRelease(app, "good-next");
  ok(`${app.url} serves release good-next`);
}

export async function runScenarios(h: Harness, options: { keep: boolean }): Promise<void> {
  const flows: [string, (h: Harness, app: App) => Promise<void>][] = [
    ["main", mainFlow],
    ["quick", quickPushes],
  ];
  for (const [label, flow] of flows) {
    console.log(`\n== ${label} flow`);
    const app = await createScratchApp(h, label);
    try {
      await flow(h, app);
    } finally {
      if (options.keep) console.log(`  kept ${app.subdomain} (--keep)`);
      else await deleteScratchApp(h, app);
    }
  }
}
