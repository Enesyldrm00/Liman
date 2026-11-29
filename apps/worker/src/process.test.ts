import { describe, expect, it } from "vitest";
import { baseEnv, runProcess } from "./process.js";

const node = process.execPath;

function collect() {
  const lines: [string, string][] = [];
  return { lines, onLine: (stream: string, line: string) => lines.push([stream, line]) };
}

describe("runProcess", () => {
  it("streams stdout and stderr lines and reports the exit code", async () => {
    const { lines, onLine } = collect();
    const result = await runProcess(
      node,
      ["-e", "console.log('out1\\nout2'); console.error('err'); process.exit(3)"],
      { env: baseEnv(), signal: new AbortController().signal, onLine },
    );
    expect(result).toEqual({ code: 3, aborted: false });
    expect(lines).toEqual(
      expect.arrayContaining([
        ["stdout", "out1"],
        ["stdout", "out2"],
        ["stderr", "err"],
      ]),
    );
  });

  it("passes only the given environment, never the worker's own", async () => {
    process.env.LIMAN_TEST_WORKER_SECRET = "must-not-leak";
    try {
      const { lines, onLine } = collect();
      await runProcess(node, ["-e", "console.log(JSON.stringify(Object.keys(process.env)))"], {
        env: { ...baseEnv(), ONLY_THIS: "1" },
        signal: new AbortController().signal,
        onLine,
      });
      const keys = JSON.parse(lines[0]?.[1] ?? "[]") as string[];
      expect(keys).toContain("ONLY_THIS");
      expect(keys).not.toContain("LIMAN_TEST_WORKER_SECRET");
      expect(keys).not.toContain("DATABASE_URL");
    } finally {
      delete process.env.LIMAN_TEST_WORKER_SECRET;
    }
  });

  it("kills a running process when the signal is aborted", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const running = runProcess(node, ["-e", "setInterval(() => {}, 1000)"], {
      env: baseEnv(),
      signal: controller.signal,
      onLine: () => undefined,
    });
    setTimeout(() => {
      controller.abort("cancelled");
    }, 200);
    const result = await running;
    expect(result.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it.skipIf(process.platform === "win32")(
    "kills the whole process group, not only the direct child",
    async () => {
      const controller = new AbortController();
      const { lines, onLine } = collect();
      // The child starts a grandchild that would outlive it, prints its PID, then waits.
      const script = `
        const { spawn } = require("node:child_process");
        const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
        console.log(grandchild.pid);
        setInterval(() => {}, 1000);
      `;
      const running = runProcess(node, ["-e", script], {
        env: baseEnv(),
        signal: controller.signal,
        onLine,
      });
      while (lines.length === 0) await new Promise((r) => setTimeout(r, 20));
      const grandchildPid = Number(lines[0]?.[1]);
      controller.abort("cancelled");
      await running;
      await new Promise((r) => setTimeout(r, 200));
      expect(() => process.kill(grandchildPid, 0)).toThrow();
    },
  );

  it("rejects when the command does not exist", async () => {
    await expect(
      runProcess("liman-no-such-command", [], {
        env: baseEnv(),
        signal: new AbortController().signal,
        onLine: () => undefined,
      }),
    ).rejects.toThrow();
  });
});
