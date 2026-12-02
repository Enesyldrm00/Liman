import { execFile } from "node:child_process";
import { promisify } from "node:util";

// The scenario commits of liman-sample-app are named by tags (ROADMAP section 14). The
// script turns them into commit SHAs with `git ls-remote`, which needs no clone.

/** Tags the script deploys; each points to one commit off the sample app's main. */
export const SCENARIO_TAGS = ["good", "good-next", "bad-health", "bad-build", "crash"] as const;
export type ScenarioTag = (typeof SCENARIO_TAGS)[number];
export type ScenarioCommits = Readonly<Record<ScenarioTag, string>>;

const LINE = /^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/;

/**
 * Commit SHA of every tag in `git ls-remote --tags` output. An annotated tag is listed
 * twice: the tag object, then `^{}` with the commit it points to; the commit wins.
 */
export function parseLsRemoteTags(output: string): Map<string, string> {
  const objects = new Map<string, string>();
  const commits = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = LINE.exec(line.trim());
    if (!match) continue;
    const [, sha, name, peeled] = match;
    if (sha === undefined || name === undefined) continue;
    (peeled ? commits : objects).set(name, sha);
  }
  for (const [name, sha] of objects) {
    if (!commits.has(name)) commits.set(name, sha);
  }
  return commits;
}

export function pickScenarioCommits(tags: Map<string, string>, repo: string): ScenarioCommits {
  const missing = SCENARIO_TAGS.filter((tag) => !tags.has(tag));
  if (missing.length > 0) {
    throw new Error(`${repo} has no tag ${missing.join(", ")} (see its README)`);
  }
  return Object.fromEntries(SCENARIO_TAGS.map((tag) => [tag, tags.get(tag)])) as Record<
    ScenarioTag,
    string
  >;
}

/**
 * Environment for git: only what it needs to run. Liman's secrets stay out of git, its
 * credential helpers and hooks; no prompt, so a private or mistyped repository fails at
 * once instead of waiting for a password.
 */
export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP"];
  const out: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  for (const key of keep) {
    if (env[key] !== undefined) out[key] = env[key];
  }
  return out;
}

export async function resolveScenarioCommits(repo: string): Promise<ScenarioCommits> {
  const { stdout } = await promisify(execFile)(
    "git",
    ["ls-remote", "--tags", "--", `https://github.com/${repo}.git`],
    { timeout: 30_000, env: gitEnv(process.env) },
  );
  return pickScenarioCommits(parseLsRemoteTags(stdout), repo);
}
