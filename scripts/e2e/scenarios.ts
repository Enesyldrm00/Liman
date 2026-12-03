import type { App } from "@liman/shared";
import { ApiError } from "./api.js";
import {
  activeDeployment,
  createScratchApp,
  deleteScratchApp,
  describeBuild,
  liveRelease,
  push,
  waitForAnyRelease,
  waitForBuild,
  waitForBuildId,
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

const NO_ANSWER = "no answer";

/** Requests asked during the run, for the summary at the end. */
export interface Tally {
  /** While a good version replaced another. */
  switching: number;
  /** While a broken version was tried and refused. */
  refusing: number;
}

function countOf(seen: Map<string, number>): number {
  return [...seen.values()].reduce((a, b) => a + b, 0);
}

function show(seen: Map<string, number>): string {
  return JSON.stringify(Object.fromEntries(seen));
}

/**
 * Asks the app for its release every `intervalMs` until stopped, and counts the answers by
 * release ("no answer" for an error or a timeout). Used while a version is switched or a
 * broken one is tried: no request may go unanswered.
 */
function watchRelease(app: App, intervalMs = 250) {
  const seen = new Map<string, number>();
  const state = { running: true };
  const loop = (async () => {
    while (state.running) {
      const release = (await liveRelease(app)) ?? NO_ANSWER;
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
  tally: Tally,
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

  const total = countOf(seen);
  const served = seen.get(liveTag) ?? 0;
  check(served === total, `${tag}: the old release did not answer every request: ${show(seen)}`);
  ok(`${liveTag} answered ${String(served)}/${String(total)} requests during the attempt`);
  // A build that fails before its deploy never touches traffic; only deploy attempts count.
  if (expectedStage === "deploying") tally.refusing += total;

  const own = (await h.api.deployments(app.id)).filter((d) => d.buildId === build.id);
  if (expectedStage === "deploying") {
    check(
      own.length === 1 && own[0]?.status === "failed",
      `${tag}: expected its deployment to be failed, got ${own.map((d) => d.status).join(", ") || "none"}`,
    );
    ok("its deployment is failed");
  } else {
    check(own.length === 0, `${tag}: a build that never built has a deployment`);
    ok("no deployment was attempted");
  }

  const after = await activeDeployment(h, app);
  check(
    after?.id === before?.id,
    `${tag}: the active deployment changed from ${before?.id ?? "none"} to ${after?.id ?? "none"}`,
  );
  ok("the active deployment did not change");
}

/**
 * Pushes a good commit. With `replacing`, the app is asked for its release throughout and
 * every request must be answered, by the old release or the new one (no downtime).
 */
async function pushGood(
  h: Harness,
  app: App,
  tag: ScenarioTag,
  replacing?: { tag: ScenarioTag; tally: Tally },
) {
  const stop = replacing ? watchRelease(app) : undefined;
  await push(h, tag);
  const build = await waitForBuild(h, app, tag);
  check(build.status === "succeeded", `${tag}: expected succeeded, got ${describeBuild(build)}`);
  ok(`build succeeded`);
  await waitForRelease(app, tag);
  ok(`${app.url} serves release ${tag}`);
  if (stop && replacing) {
    const seen = await stop();
    const total = countOf(seen);
    const answered = (seen.get(replacing.tag) ?? 0) + (seen.get(tag) ?? 0);
    check(answered === total, `${tag}: requests failed during the switch: ${show(seen)}`);
    replacing.tally.switching += total;
    ok(
      `all ${String(total)} requests answered during the switch (${String(seen.get(replacing.tag) ?? 0)} by ${replacing.tag}, ${String(seen.get(tag) ?? 0)} by ${tag})`,
    );
  }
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
async function mainFlow(h: Harness, app: App, tally: Tally): Promise<void> {
  step("good commit goes live");
  const good = await pushGood(h, app, "good");

  step("a second good commit replaces it, without a failed request");
  await pushGood(h, app, "good-next", { tag: "good", tally });
  const replaced = await activeDeployment(h, app);

  step("a commit whose health check fails: the old version stays");
  await pushBroken(h, app, "bad-health", "deploying", "good-next", tally);

  step("a commit that exits on start: the old version stays");
  await pushBroken(h, app, "crash", "deploying", "good-next", tally);

  step("a commit whose build breaks: failed (building)");
  await pushBroken(h, app, "bad-build", "building", "good-next", tally);

  step("rollback to the first good build");
  const requested = await h.api.createDeployment(app.id, { kind: "rollback", buildId: good.id });
  const done = await waitForDeployment(h, app, requested.id);
  check(done.status === "active", `rollback: expected active, got ${done.status}`);
  await waitForRelease(app, "good");
  ok(`${app.url} serves release good again`);
  const deployments = await h.api.deployments(app.id);
  const active = deployments.filter((d) => d.status === "active");
  check(
    active.length === 1 && active[0]?.id === requested.id && active[0].buildId === good.id,
    `rollback: expected the rollback of good as the one active deployment, got ${String(active.length)}`,
  );
  const previous = deployments.find((d) => d.id === replaced?.id);
  check(
    previous?.status === "superseded",
    `rollback: good-next is ${previous?.status ?? "missing"}`,
  );
  ok("the rollback is the one active deployment; good-next is superseded");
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

/** The manual build's window (ROADMAP 1.7): one per app per 10 seconds. */
const MANUAL_BUILD_WINDOW_MS = 10_000;

/** Manual build (1.7): a new app goes live without a push, and a commit can be rebuilt. */
async function manualBuild(h: Harness, app: App): Promise<void> {
  step("a new app goes live without a push (manual build)");
  const startedAt = Date.now();
  const first = await h.api.startBuild(app.id);
  check(first.trigger === "manual", `manual build: trigger is ${first.trigger}`);
  ok(`manual build of ${first.commitSha.slice(0, 7)} queued`);

  const limited = await h.api.startBuild(app.id).then(
    () => null,
    (error: unknown) => error,
  );
  check(
    limited instanceof ApiError && limited.status === 429,
    `a second manual build within 10 s: expected 429, got ${String(limited)}`,
  );
  ok("a second request within 10 s is refused (429)");

  const built = await waitForBuildId(h, first.id);
  check(built.status === "succeeded", `manual build: got ${describeBuild(built)}`);
  const release = await waitForAnyRelease(app);
  ok(`build succeeded; ${app.url} serves release ${release}`);

  step("the same commit can be built again");
  const wait = startedAt + MANUAL_BUILD_WINDOW_MS - Date.now();
  if (wait > 0) await sleep(wait + 500);
  const again = await h.api.startBuild(app.id);
  check(
    again.id !== first.id && again.commitSha === first.commitSha,
    "manual build: expected a new build of the same commit",
  );
  const rebuilt = await waitForBuildId(h, again.id);
  check(rebuilt.status === "succeeded", `rebuild: got ${describeBuild(rebuilt)}`);
  const active = (await h.api.deployments(app.id)).filter((d) => d.status === "active");
  check(
    active.length === 1 && active[0]?.buildId === again.id,
    `rebuild: expected its deployment to be the one active, got ${String(active.length)}`,
  );
  ok("a new build of the same commit succeeded and is the one active deployment");
}

export async function runScenarios(h: Harness, options: { keep: boolean }): Promise<Tally> {
  const tally: Tally = { switching: 0, refusing: 0 };
  const flows: [string, (h: Harness, app: App, tally: Tally) => Promise<void>][] = [
    ["main", mainFlow],
    ["quick", quickPushes],
    ["manual", manualBuild],
  ];
  for (const [label, flow] of flows) {
    console.log(`\n== ${label} flow`);
    const app = await createScratchApp(h, label);
    try {
      await flow(h, app, tally);
    } finally {
      if (options.keep) console.log(`  kept ${app.subdomain} (--keep)`);
      else await deleteScratchApp(h, app);
    }
  }
  return tally;
}
