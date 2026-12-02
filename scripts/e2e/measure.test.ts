import type { Build } from "@liman/shared";
import { describe, expect, it } from "vitest";
import { buildSeconds, summarize } from "./measure.js";

function build(startedAt: string | null, finishedAt: string | null): Build {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    appId: "00000000-0000-4000-8000-000000000002",
    trigger: "push",
    commitSha: "a".repeat(40),
    commitMessage: null,
    commitAuthor: null,
    status: "succeeded",
    failedStage: null,
    errorMessage: null,
    imageRef: null,
    queuedAt: "2026-12-02T10:00:00.000Z",
    startedAt,
    finishedAt,
  };
}

describe("buildSeconds", () => {
  it("is finished_at - started_at (ROADMAP section 18), not counted from queued_at", () => {
    expect(buildSeconds(build("2026-12-02T10:00:05.000Z", "2026-12-02T10:00:17.500Z"))).toBe(12.5);
  });

  it("refuses a build without both times", () => {
    expect(() => buildSeconds(build("2026-12-02T10:00:05.000Z", null))).toThrow();
  });
});

describe("summarize", () => {
  it("takes the medians over all builds and all pushes", () => {
    const sum = summarize([
      { buildSeconds: [10, 12], pushToLiveSeconds: 14 },
      { buildSeconds: [9, 30], pushToLiveSeconds: 11 },
      { buildSeconds: [11, 11], pushToLiveSeconds: 40 },
    ]);
    expect(sum).toEqual({
      builds: 6,
      buildMedianSeconds: 11,
      buildMinSeconds: 9,
      buildMaxSeconds: 30,
      pushes: 3,
      pushToLiveMedianSeconds: 14,
      pushToLiveMinSeconds: 11,
      pushToLiveMaxSeconds: 40,
    });
  });
});
