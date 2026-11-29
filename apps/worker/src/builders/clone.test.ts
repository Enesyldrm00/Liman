import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AbortedError, StepError } from "../pipeline/errors.js";
import { cloneCommit, gitEnv } from "./clone.js";

const TOKEN = "ghs_TestToken1234567890abcdef";
const root = mkdtempSync(join(tmpdir(), "liman-clone-test-"));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

let remoteUrl: string;
let firstSha: string;
let secondSha: string;

beforeAll(() => {
  // A source repository with two commits; the first one is not a branch tip.
  const src = join(root, "src");
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", src]);
  git(src, "config", "user.email", "test@liman.test");
  git(src, "config", "user.name", "Liman Test");
  writeFileSync(join(src, "version.txt"), "one\n");
  git(src, "add", ".");
  git(src, "commit", "--quiet", "-m", "first");
  firstSha = git(src, "rev-parse", "HEAD");
  writeFileSync(join(src, "version.txt"), "two\n");
  git(src, "commit", "--quiet", "-am", "second");
  secondSha = git(src, "rev-parse", "HEAD");
  // GitHub allows fetching any reachable commit by SHA; a local repository must opt in.
  git(src, "config", "uploadpack.allowReachableSHA1InWant", "true");
  git(src, "config", "uploadpack.allowAnySHA1InWant", "true");
  remoteUrl = pathToFileURL(src).href;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

let dirCount = 0;
const freshDir = () => {
  dirCount += 1;
  return join(root, `checkout-${String(dirCount)}`);
};

function collect() {
  const lines: string[] = [];
  return { lines, log: (_stream: string, line: string) => lines.push(line) };
}

describe("cloneCommit", () => {
  it("checks out exactly the given commit, even one that is not a branch tip", async () => {
    const dir = freshDir();
    await cloneCommit({
      dir,
      repoUrl: remoteUrl,
      token: TOKEN,
      commitSha: firstSha,
      signal: new AbortController().signal,
      log: collect().log,
      allowProtocols: ["file"],
    });
    expect(readFileSync(join(dir, "version.txt"), "utf8").trim()).toBe("one");
    // `.git` is not part of the build context.
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(secondSha).not.toBe(firstSha);
  });

  it("refuses anything but a full commit SHA", async () => {
    for (const commitSha of ["main", firstSha.slice(0, 12), `${firstSha} --upload-pack=x`]) {
      await expect(
        cloneCommit({
          dir: freshDir(),
          repoUrl: remoteUrl,
          token: TOKEN,
          commitSha,
          signal: new AbortController().signal,
          log: collect().log,
          allowProtocols: ["file"],
        }),
      ).rejects.toBeInstanceOf(StepError);
    }
  });

  it("fails with a StepError for an unknown commit", async () => {
    const { lines, log } = collect();
    const error = await cloneCommit({
      dir: freshDir(),
      repoUrl: remoteUrl,
      token: TOKEN,
      commitSha: "f".repeat(40),
      signal: new AbortController().signal,
      log,
      allowProtocols: ["file"],
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StepError);
    expect((error as StepError).message).toMatch(/^Cloning failed: could not fetch the commit/);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("refuses transports that are not allowed (https only by default)", async () => {
    await expect(
      cloneCommit({
        dir: freshDir(),
        repoUrl: remoteUrl,
        token: TOKEN,
        commitSha: firstSha,
        signal: new AbortController().signal,
        log: collect().log,
      }),
    ).rejects.toBeInstanceOf(StepError);
  });

  it("sends the token only as an Authorization header and never prints it", async () => {
    // An HTTP remote that records what git sends and refuses it, the way GitHub answers
    // a bad token. Git prints the URL in its error; the token must not be in there.
    const seen: IncomingHttpHeaders[] = [];
    const urls: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      urls.push(req.url ?? "");
      res.writeHead(403, { "content-type": "text/plain" }).end(`denied ${TOKEN}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const { lines, log } = collect();
      const error = await cloneCommit({
        dir: freshDir(),
        repoUrl: `http://127.0.0.1:${String(port)}/enes/app.git`,
        token: TOKEN,
        commitSha: firstSha,
        signal: new AbortController().signal,
        log,
        allowProtocols: ["http"],
      }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(StepError);
      const expected = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
      expect(seen[0]?.authorization).toBe(expected);
      expect(urls.join(" ")).not.toContain(TOKEN);
      const printed = [...lines, (error as Error).message].join("\n");
      expect(printed).not.toContain(TOKEN);
      expect(printed).not.toContain(expected.slice("Basic ".length));
    } finally {
      server.close();
    }
  });

  it("does not follow a redirect, so the header cannot travel to another host", async () => {
    const elsewhere: IncomingHttpHeaders[] = [];
    const target = createServer((req, res) => {
      elsewhere.push(req.headers);
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetPort = (target.address() as AddressInfo).port;
    const redirector = createServer((req, res) => {
      res
        .writeHead(302, { location: `http://localhost:${String(targetPort)}${req.url ?? "/"}` })
        .end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
    const port = (redirector.address() as AddressInfo).port;
    try {
      const error = await cloneCommit({
        dir: freshDir(),
        repoUrl: `http://127.0.0.1:${String(port)}/enes/app.git`,
        token: TOKEN,
        commitSha: firstSha,
        signal: new AbortController().signal,
        log: collect().log,
        allowProtocols: ["http"],
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StepError);
      expect(elsewhere).toHaveLength(0);
    } finally {
      redirector.close();
      target.close();
    }
  });

  it("stops git when the signal is aborted", async () => {
    // A remote that never answers keeps `git fetch` waiting.
    const server = createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort("cancelled");
      }, 300);
      const error = await cloneCommit({
        dir: freshDir(),
        repoUrl: `http://127.0.0.1:${String(port)}/enes/app.git`,
        token: TOKEN,
        commitSha: firstSha,
        signal: controller.signal,
        log: collect().log,
        allowProtocols: ["http"],
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AbortedError);
      expect((error as AbortedError).reason).toBe("cancelled");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("gitEnv", () => {
  it("keeps the token out of arguments and scopes the header to the remote's origin", () => {
    const { env, secrets } = gitEnv({
      repoUrl: "https://github.com/enes/app.git",
      token: TOKEN,
    });
    expect(env).toMatchObject({
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "https",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_KEY_1: "http.followRedirects",
      GIT_CONFIG_VALUE_1: "false",
    });
    expect(env.GIT_CONFIG_VALUE_0).toMatch(/^Authorization: Basic /);
    expect(secrets).toContain(TOKEN);
    expect(Object.keys(env)).not.toContain("DATABASE_URL");
  });
});
