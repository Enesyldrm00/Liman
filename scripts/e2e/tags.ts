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

export async function resolveScenarioCommits(repo: string): Promise<ScenarioCommits> {
  const { stdout } = await promisify(execFile)("git", [
    "ls-remote",
    "--tags",
    `https://github.com/${repo}.git`,
  ]);
  return pickScenarioCommits(parseLsRemoteTags(stdout), repo);
}
