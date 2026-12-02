import { describe, expect, it } from "vitest";
import { median, waitFor, WaitTimeout } from "./wait.js";

describe("median", () => {
  it.each([
    [[5], 5],
    [[3, 1, 2], 2],
    [[4, 1, 3, 2], 2.5],
    [[10, 10, 1], 10],
  ])("of %j is %d", (values, expected) => {
    expect(median(values)).toBe(expected);
  });

  it("does not reorder its input", () => {
    const values = [3, 1, 2];
    median(values);
    expect(values).toEqual([3, 1, 2]);
  });

  it("refuses an empty list", () => {
    expect(() => median([])).toThrow();
  });
});

describe("waitFor", () => {
  it("returns the first value the probe reports as done", async () => {
    let calls = 0;
    const result = await waitFor({
      what: "three calls",
      timeoutMs: 1000,
      intervalMs: 1,
      probe: () => {
        calls += 1;
        return Promise.resolve({ done: calls === 3 ? "ready" : undefined, seen: calls });
      },
    });
    expect(result).toBe("ready");
    expect(calls).toBe(3);
  });

  it("times out with what it waited for and the last thing it saw", async () => {
    let clock = 0;
    const wait = waitFor({
      what: "release good",
      timeoutMs: 5000,
      intervalMs: 1,
      now: () => (clock += 2000),
      probe: () => Promise.resolve({ done: undefined, seen: "bad-health" }),
      describe: (seen) => `release ${seen}`,
    });
    await expect(wait).rejects.toThrow(WaitTimeout);
    await expect(wait).rejects.toThrow("waiting for release good; last seen: release bad-health");
  });
});

describe("waitFor with transient errors", () => {
  it("keeps waiting through an error the caller calls transient", async () => {
    let calls = 0;
    const result = await waitFor({
      what: "a flaky probe",
      timeoutMs: 1000,
      intervalMs: 1,
      transient: (error) => error instanceof Error && error.message === "502",
      probe: () => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("502"));
        return Promise.resolve({ done: "ok", seen: calls });
      },
    });
    expect(result).toBe("ok");
  });

  it("stops at once on any other error", async () => {
    const wait = waitFor({
      what: "a probe",
      timeoutMs: 1000,
      intervalMs: 1,
      transient: () => false,
      probe: () => Promise.reject(new Error("401")),
    });
    await expect(wait).rejects.toThrow("401");
  });

  it("reports the last transient error when it times out", async () => {
    let clock = 0;
    const wait = waitFor({
      what: "the API",
      timeoutMs: 1000,
      intervalMs: 1,
      now: () => (clock += 600),
      transient: () => true,
      probe: () => Promise.reject(new Error("connect ECONNREFUSED")),
    });
    await expect(wait).rejects.toThrow("last seen: error: connect ECONNREFUSED");
  });
});
