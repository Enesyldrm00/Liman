import { describe, expect, it } from "vitest";
import { gitEnv, parseLsRemoteTags, pickScenarioCommits, SCENARIO_TAGS } from "./tags.js";

const sha = (c: string) => c.repeat(40);

describe("parseLsRemoteTags", () => {
  it("uses the commit of an annotated tag, not the tag object", () => {
    const out = [
      `${sha("1")}\trefs/tags/good`,
      `${sha("2")}\trefs/tags/good^{}`,
      `${sha("3")}\trefs/tags/light`,
    ].join("\n");
    expect(parseLsRemoteTags(out)).toEqual(
      new Map([
        ["good", sha("2")],
        ["light", sha("3")],
      ]),
    );
  });

  it("ignores Windows line endings and unrelated lines", () => {
    const out = `warning: something\r\n${sha("a")}\trefs/tags/crash\r\n${sha("b")}\trefs/heads/main\r\n`;
    expect(parseLsRemoteTags(out)).toEqual(new Map([["crash", sha("a")]]));
  });
});

describe("pickScenarioCommits", () => {
  it("returns every scenario tag's commit", () => {
    const tags = new Map(SCENARIO_TAGS.map((t, i) => [t, sha(String(i))]));
    expect(pickScenarioCommits(tags, "o/r")).toMatchObject({ good: sha("0"), crash: sha("4") });
  });

  it("names the missing tags", () => {
    expect(() => pickScenarioCommits(new Map([["good", sha("0")]]), "o/r")).toThrow(
      "o/r has no tag good-next, bad-health, bad-build, crash",
    );
  });
});

describe("gitEnv", () => {
  it("passes only what git needs, never Liman's secrets, and turns prompts off", () => {
    const env = gitEnv({
      PATH: "/usr/bin",
      HOME: "/home/me",
      E2E_SESSION: "token",
      GITHUB_WEBHOOK_SECRET: "secret",
      LIMAN_ENCRYPTION_KEY: "key",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/me",
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
    });
  });
});
