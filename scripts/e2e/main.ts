import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { prepare } from "./harness.js";
import { runMeasurements } from "./measure.js";
import { runScenarios } from "./scenarios.js";

// pnpm e2e                    the end-to-end scenarios (ROADMAP section 14)
// pnpm e2e --measure          build time and push-to-live, 10 rounds (section 18)
// pnpm e2e --measure --rounds 3
// pnpm e2e --keep             leave the scratch apps running, to look at them
//
// Needs the stack (pnpm stack:up) and the values described in README "End-to-end tests".

const USAGE = "usage: pnpm e2e [--measure [--rounds N]] [--keep]";

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      measure: { type: "boolean", default: false },
      rounds: { type: "string", default: "10" },
      keep: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const rounds = Number(values.rounds);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50) {
    console.error(`--rounds must be between 1 and 50\n${USAGE}`);
    return 2;
  }

  // The repository's .env, wherever the script is started from. Values already in the
  // environment win, as with the stack itself.
  const envFile = fileURLToPath(new URL("../../.env", import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const harness = await prepare(loadConfig(process.env));
  const started = performance.now();
  if (values.measure) {
    await runMeasurements(harness, rounds);
  } else {
    await runScenarios(harness, { keep: values.keep });
    console.log("\nAll end-to-end checks passed.");
  }
  console.log(`(${((performance.now() - started) / 1000).toFixed(0)} s)`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
