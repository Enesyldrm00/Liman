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
