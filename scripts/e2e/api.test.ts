import { describe, expect, it } from "vitest";
import { ApiError, isTransientError } from "./api.js";

function networkError(code: string): Error {
  return Object.assign(new Error(`connect ${code}`), { code });
}

describe("isTransientError", () => {
  it.each([
    ["a 502", new ApiError(502, "GET /x: Bad gateway")],
    ["a 503", new ApiError(503, "GET /x: down")],
    ["a 429", new ApiError(429, "GET /x: slow down")],
    ["a refused connection", networkError("ECONNREFUSED")],
    ["a reset connection", networkError("ECONNRESET")],
    ["a request timeout", new Error("GET http://liman.localhost timed out")],
  ])("retries %s", (_name, error) => {
    expect(isTransientError(error)).toBe(true);
  });

  it.each([
    ["an expired session", new ApiError(401, "GET /me: Not signed in")],
    ["a missing app", new ApiError(404, "GET /apps/x: Not found")],
    ["a schema mismatch", new Error("GET /x: unexpected response")],
    ["a non-error", "boom"],
  ])("does not retry %s", (_name, error) => {
    expect(isTransientError(error)).toBe(false);
  });
});
