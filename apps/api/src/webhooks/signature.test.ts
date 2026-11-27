import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signBody, verifySignature } from "./signature.js";

const SECRET = "webhook-secret-for-tests-0123";
const body = Buffer.from('{"zen":"Keep it logically awesome.","hook_id":1}');

// The example from GitHub's documentation ("Validating webhook deliveries").
const DOC_SECRET = "It's a Secret to Everybody";
const DOC_BODY = Buffer.from("Hello, World!");
const DOC_SIGNATURE = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

describe("verifySignature", () => {
  it("accepts GitHub's documented example", () => {
    expect(verifySignature(DOC_SECRET, DOC_BODY, DOC_SIGNATURE)).toBe(true);
    expect(signBody(DOC_SECRET, DOC_BODY)).toBe(DOC_SIGNATURE);
  });

  it("accepts the right signature", () => {
    expect(verifySignature(SECRET, body, signBody(SECRET, body))).toBe(true);
  });

  it("rejects a signature made with another secret", () => {
    expect(verifySignature(SECRET, body, signBody("another-secret-0123456789", body))).toBe(false);
  });

  it("rejects a signature of another body (one byte changed)", () => {
    const changed = Buffer.from(body);
    changed[2] = (changed[2] ?? 0) ^ 0x01;
    expect(verifySignature(SECRET, changed, signBody(SECRET, body))).toBe(false);
  });

  it("rejects the same JSON with different whitespace: only the raw bytes count", () => {
    const reformatted = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
    expect(verifySignature(SECRET, reformatted, signBody(SECRET, body))).toBe(false);
  });

  it("rejects a missing header", () => {
    expect(verifySignature(SECRET, body, undefined)).toBe(false);
  });

  it.each([
    ["empty", ""],
    ["no prefix", createHmac("sha256", SECRET).update(body).digest("hex")],
    ["sha1 (X-Hub-Signature)", `sha1=${createHmac("sha1", SECRET).update(body).digest("hex")}`],
    ["too short", signBody(SECRET, body).slice(0, -2)],
    ["too long", `${signBody(SECRET, body)}00`],
    ["upper-case hex", signBody(SECRET, body).toUpperCase().replace("SHA256=", "sha256=")],
    ["not hex", `sha256=${"z".repeat(64)}`],
    ["surrounding space", ` ${signBody(SECRET, body)}`],
  ])("rejects a malformed header: %s", (_name, header) => {
    expect(verifySignature(SECRET, body, header)).toBe(false);
  });
});
