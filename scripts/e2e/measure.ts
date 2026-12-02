import os from "node:os";
import type { Build } from "@liman/shared";
import {
  createScratchApp,
  deleteScratchApp,
  describeBuild,
  push,
  waitForBuild,
  waitForRelease,
  type Harness,
} from "./harness.js";
import { median } from "./wait.js";

// Measurements for the README (ROADMAP section 18). Each round uses a fresh app (the replay
// guard builds a commit once per app): `good` goes live first, then the `good-next` push is
// timed while `good` is serving, so the number includes the traffic switch.
//
// - Build time: `finished_at - started_at` of every build, as the API reports it: clone,
//   image build, push to the registry and deploy (a build is `succeeded` once deployed).
// - Push to live: from sending the signed webhook to the first response with the new
//   release. GitHub's and smee's delivery delay are not included.

export interface Round {
  buildSeconds: number[];
  pushToLiveSeconds: number;
}

export function buildSeconds(build: Build): number {
  if (build.startedAt === null || build.finishedAt === null) {
    throw new Error(`build ${build.id} has no start or finish time`);
  }
  return (Date.parse(build.finishedAt) - Date.parse(build.startedAt)) / 1000;
}

async function succeeded(...args: Parameters<typeof waitForBuild>): Promise<Build> {
  const build = await waitForBuild(...args);
  if (build.status !== "succeeded") throw new Error(`build ${describeBuild(build)}`);
  return build;
}

async function round(h: Harness, n: number): Promise<Round> {
  const app = await createScratchApp(h, `measure ${String(n)}`);
  try {
    await push(h, "good");
    const first = await succeeded(h, app, "good");
    await waitForRelease(app, "good");

    const start = performance.now();
    await push(h, "good-next");
    await waitForRelease(app, "good-next", { intervalMs: 100 });
    const pushToLiveSeconds = (performance.now() - start) / 1000;

    const second = await succeeded(h, app, "good-next");
    return { buildSeconds: [buildSeconds(first), buildSeconds(second)], pushToLiveSeconds };
  } finally {
    await deleteScratchApp(h, app);
  }
}

export function summarize(rounds: readonly Round[]) {
  const builds = rounds.flatMap((r) => r.buildSeconds);
  const pushes = rounds.map((r) => r.pushToLiveSeconds);
  return {
    builds: builds.length,
    buildMedianSeconds: median(builds),
    buildMinSeconds: Math.min(...builds),
    buildMaxSeconds: Math.max(...builds),
    pushes: pushes.length,
    pushToLiveMedianSeconds: median(pushes),
    pushToLiveMinSeconds: Math.min(...pushes),
    pushToLiveMaxSeconds: Math.max(...pushes),
  };
}

const s = (value: number) => `${value.toFixed(1)} s`;

export async function runMeasurements(h: Harness, rounds: number): Promise<void> {
  const results: Round[] = [];
  for (let n = 1; n <= rounds; n++) {
    console.log(`\n== round ${String(n)}/${String(rounds)}`);
    const r = await round(h, n);
    console.log(
      `  builds ${r.buildSeconds.map(s).join(", ")}; push to live ${s(r.pushToLiveSeconds)}`,
    );
    results.push(r);
  }

  const sum = summarize(results);
  const cpu = os.cpus()[0]?.model ?? "unknown CPU";
  console.log(
    `\n== results (${new Date().toISOString().slice(0, 10)}, ${os.platform()}, ${cpu}, ${String(Math.round(os.totalmem() / 2 ** 30))} GB RAM)`,
  );
  console.log(`| Measurement | Median | Min–max | Samples |`);
  console.log(`| --- | --- | --- | --- |`);
  console.log(
    `| Build time (clone, build, push, deploy) | ${s(sum.buildMedianSeconds)} | ${s(sum.buildMinSeconds)}–${s(sum.buildMaxSeconds)} | ${String(sum.builds)} builds |`,
  );
  console.log(
    `| Push to live (webhook sent → new release answers) | ${s(sum.pushToLiveMedianSeconds)} | ${s(sum.pushToLiveMinSeconds)}–${s(sum.pushToLiveMaxSeconds)} | ${String(sum.pushes)} pushes |`,
  );
}
