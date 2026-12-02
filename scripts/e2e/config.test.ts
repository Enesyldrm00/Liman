import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const env = {
  LIMAN_PUBLIC_URL: "http://liman.localhost/",
  GITHUB_WEBHOOK_SECRET: "0123456789abcdef0123456789",
  E2E_SESSION: "session-token",
  E2E_SAMPLE_REPO: "someone/liman-sample-app",
};

describe("loadConfig", () => {
  it("derives the API and webhook URLs and the session cookie", () => {
    expect(loadConfig(env)).toEqual({
      publicUrl: "http://liman.localhost",
      apiUrl: "http://liman.localhost/api",
      webhookUrl: "http://liman.localhost/api/webhooks/github",
      webhookSecret: env.GITHUB_WEBHOOK_SECRET,
      sessionCookie: "liman_session=session-token",
      sampleRepo: "someone/liman-sample-app",
      branch: "e2e",
    });
  });

  it("uses the __Host- cookie in production, like the API", () => {
    expect(loadConfig({ ...env, NODE_ENV: "production" }).sessionCookie).toBe(
      "__Host-liman_session=session-token",
    );
  });

  it("lists what is missing without echoing any value", () => {
    const run = () =>
      loadConfig({ ...env, E2E_SESSION: "", GITHUB_WEBHOOK_SECRET: "short-secret-xyz" });
    expect(run).toThrow(/E2E_SESSION is not set/);
    expect(run).toThrow(/GITHUB_WEBHOOK_SECRET/);
    expect(run).not.toThrow(/short-secret-xyz/);
  });

  it.each(["liman-sample-app", "a/b/c", "https://github.com/a/b"])(
    "rejects E2E_SAMPLE_REPO %s",
    (repo) => {
      expect(() => loadConfig({ ...env, E2E_SAMPLE_REPO: repo })).toThrow(/owner\/name/);
    },
  );
});

describe("loadConfig and the transport", () => {
  it("refuses plain http to a host that is not localhost: the cookie would travel in clear", () => {
    expect(() => loadConfig({ ...env, LIMAN_PUBLIC_URL: "http://liman.example.com" })).toThrow(
      /must use https/,
    );
  });

  it("accepts https anywhere and http on localhost", () => {
    expect(loadConfig({ ...env, LIMAN_PUBLIC_URL: "https://liman.example.com" }).apiUrl).toBe(
      "https://liman.example.com/api",
    );
    expect(loadConfig({ ...env, LIMAN_PUBLIC_URL: "http://localhost:8080" }).apiUrl).toBe(
      "http://localhost:8080/api",
    );
  });
});
