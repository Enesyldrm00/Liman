import { StepError, sleep } from "../pipeline/errors.js";
import type { BuildHooks, BuildSpec, Builder } from "./builder.js";

type Stage = "cloning" | "building" | "pushing";

export interface FakeBuilderOptions {
  /** Time spent in each stage. A stage listed in `hangIn` waits until aborted instead. */
  stageMs?: number;
  hangIn?: Stage;
  /** Fail in this stage with this (user-visible) message. */
  failIn?: { stage: Stage; message: string };
  /** Digest to "push"; defaults to one derived from the build. */
  digest?: string;
  /** Extra lines the build stage prints (e.g. to check masking). */
  output?: string[];
}

/** A Builder for tests: no git, no Docker, scripted timing and failures. */
export function createFakeBuilder(registryHost = "localhost:5000") {
  const runs: BuildSpec[] = [];
  const options: FakeBuilderOptions = {};
  let pruned = 0;

  async function stage(name: Stage, hooks: BuildHooks): Promise<void> {
    hooks.log("stdout", `fake ${name}`);
    if (name === "building") {
      for (const line of options.output ?? []) hooks.log("stdout", line);
    }
    if (options.hangIn === name) {
      await sleep(3_600_000, hooks.signal);
    }
    await sleep(options.stageMs ?? 0, hooks.signal);
    if (options.failIn?.stage === name) {
      throw new StepError(options.failIn.message);
    }
  }

  const builder: Builder = {
    async build(spec, hooks) {
      runs.push(spec);
      await stage("cloning", hooks);
      await hooks.enterStage("building");
      await stage("building", hooks);
      await hooks.enterStage("pushing");
      await stage("pushing", hooks);
      const digest = options.digest ?? `sha256:${spec.buildId.replace(/-/g, "").padEnd(64, "0")}`;
      return `${registryHost}/liman/app-${spec.appId}@${digest}`;
    },
    prune() {
      pruned += 1;
      return Promise.resolve();
    },
  };

  return {
    builder,
    runs,
    /** Changes the script for the next builds. */
    set(next: FakeBuilderOptions) {
      for (const key of Object.keys(options) as (keyof FakeBuilderOptions)[]) {
        options[key] = undefined;
      }
      Object.assign(options, next);
    },
    pruneCount: () => pruned,
  };
}
