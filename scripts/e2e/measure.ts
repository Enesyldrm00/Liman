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
// guard builds a commit once per app): `good` is the app's first deploy, then the `good-next`
// push is timed while `good` is serving, so that number includes the traffic switch.
//
// - Build time: `finished_at - started_at` of a build, as the API reports it: clone, image
//   build, push to the registry and deploy (a build is `succeeded` once deployed). First
//   deploys and updates are reported apart: they differ by a couple of seconds.
// - Push to live: from sending the signed webhook to the first response with the new
//   release. GitHub's and smee's delivery delay are not included.
// - Rounds run one after the other; the previous round's cleanup-app job may still be
//   running at the start of the next one.

export interface Round {
  firstDeploySeconds: number;
  updateSeconds: number;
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
    return {
      firstDeploySeconds: buildSeconds(first),
      updateSeconds: buildSeconds(second),
      pushToLiveSeconds,
    };
  } finally {
    await deleteScratchApp(h, app);
  }
}

export interface Stat {
  median: number;
  min: number;
  max: number;
  samples: number;
}

function stat(values: readonly number[]): Stat {
  return {
    median: median(values),
    min: Math.min(...values),
    max: Math.max(...values),
    samples: values.length,
  };
}

export function summarize(rounds: readonly Round[]) {
  return {
    firstDeploy: stat(rounds.map((r) => r.firstDeploySeconds)),
    update: stat(rounds.map((r) => r.updateSeconds)),
    pushToLive: stat(rounds.map((r) => r.pushToLiveSeconds)),
  };
}

const s = (value: number) => `${value.toFixed(1)} s`;
const row = (name: string, x: Stat, unit: string) =>
  `| ${name} | ${s(x.median)} | ${s(x.min)} – ${s(x.max)} | ${String(x.samples)} ${unit} |`;

export async function runMeasurements(h: Harness, rounds: number): Promise<void> {
  const results: Round[] = [];
  for (let n = 1; n <= rounds; n++) {
    console.log(`\n== round ${String(n)}/${String(rounds)}`);
    const r = await round(h, n);
    console.log(
      `  first deploy ${s(r.firstDeploySeconds)}, update ${s(r.updateSeconds)}; push to live ${s(r.pushToLiveSeconds)}`,
    );
    results.push(r);
  }

  const sum = summarize(results);
  const cpu = os.cpus()[0]?.model ?? "unknown CPU";
  console.log(
    `\n== results (${new Date().toISOString().slice(0, 10)}, ${os.platform()}, ${cpu}, ${String(Math.round(os.totalmem() / 2 ** 30))} GB RAM)`,
  );
  console.log(`| Measurement | Median | Range | Samples |`);
  console.log(`| --- | --- | --- | --- |`);
  console.log(
    row("Build time, first deploy (clone, build, push, deploy)", sum.firstDeploy, "builds"),
  );
  console.log(row("Build time, update (same, plus the traffic switch)", sum.update, "builds"));
  console.log(row("Push to live (webhook sent → new release answers)", sum.pushToLive, "pushes"));
}
