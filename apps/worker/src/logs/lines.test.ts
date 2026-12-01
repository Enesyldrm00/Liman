import { describe, expect, it } from "vitest";
import { MAX_LINE_LENGTH, createLineSplitter, createMasker, createTail } from "./lines.js";

function split(chunks: (string | Buffer)[]) {
  const lines: string[] = [];
  const splitter = createLineSplitter((line) => lines.push(line));
  for (const chunk of chunks) splitter.write(chunk);
  splitter.flush();
  return lines;
}

describe("createLineSplitter", () => {
  it("splits on \\n, \\r\\n and a lone \\r (progress redraws)", () => {
    expect(split(["one\ntwo\r\nthree\rfour"])).toEqual(["one", "two", "three", "four"]);
  });

  it("joins lines split across chunks, including a \\r\\n split in half", () => {
    expect(split(["par", "tial\r", "\nnext\n"])).toEqual(["partial", "next"]);
  });

  it("decodes UTF-8 characters split across chunks", () => {
    const bytes = Buffer.from("ölçüm\n");
    expect(split([bytes.subarray(0, 1), bytes.subarray(1)])).toEqual(["ölçüm"]);
  });

  it("cuts lines longer than 4 KB", () => {
    const [line] = split(["x".repeat(MAX_LINE_LENGTH + 100) + "\n"]);
    expect(line).toHaveLength(MAX_LINE_LENGTH + 1);
    expect(line?.endsWith("…")).toBe(true);
  });

  it("does not buffer an endless line without bound", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line));
    for (let i = 0; i < 10; i += 1) splitter.write("y".repeat(MAX_LINE_LENGTH));
    expect(lines.length).toBeGreaterThan(0);
  });
});

describe("masking inside the splitter", () => {
  const token = "ghs_SecretTokenOnTheCutPoint0123";
  const mask = createMasker([token]);

  it("masks a secret that sits on the 4 KB cut point", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line), mask);
    // The token starts 10 characters before the cut: cutting first would leave
    // "ghs_Secret" visible at the end of the line.
    splitter.write("x".repeat(MAX_LINE_LENGTH - 10) + token + "\n");
    splitter.flush();
    expect(lines[0]).not.toContain("ghs_Secret");
  });

  it("masks a secret that straddles a forced split of an endless line", () => {
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line), mask);
    // Exactly at the forced split (16 KB), half of the token is in each piece.
    const half = Math.floor(token.length / 2);
    splitter.write("y".repeat(MAX_LINE_LENGTH * 4 + 1 - half) + token.slice(0, half));
    splitter.write(token.slice(half) + " tail\n");
    splitter.flush();
    const all = lines.join("\n");
    expect(all).not.toContain(token.slice(half));
    expect(all).not.toContain(token.slice(0, half));
    expect(all).toContain("****");
  });

  it("keeps a secret longer than the default overlap whole across a forced split", () => {
    const longSecret = "S".repeat(3000) + "-env-value-end";
    const masker = createMasker([longSecret]);
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line), masker);
    // The split point (16 KB) falls 2000 characters into the secret.
    splitter.write("y".repeat(MAX_LINE_LENGTH * 4 + 1 - 2000) + longSecret.slice(0, 2000));
    splitter.write(longSecret.slice(2000) + " tail\n");
    splitter.flush();
    const all = lines.join("\n");
    expect(all).not.toContain("-env-value-end");
    expect(all).toContain("**** tail");
  });

  it("does not emit the kept end again when the overlap is large", () => {
    const masker = createMasker(["x".repeat(20_000)]);
    const lines: string[] = [];
    const splitter = createLineSplitter((line) => lines.push(line), masker);
    for (let i = 0; i < 10; i += 1) splitter.write("z".repeat(10_000));
    splitter.flush();
    // 100,000 characters with a 40,000 threshold: two forced splits and the rest.
    expect(lines.length).toBeLessThanOrEqual(4);
  });
});

describe("createMasker", () => {
  it("masks every line of a multi-line value on its own", () => {
    const pem = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
      "  bm90LWEtcmVhbC1rZXktanVzdC1hLXRlc3Q=  ",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const mask = createMasker([pem]);
    expect(mask("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC")).toBe("****");
    expect(mask("#5 0.2 bm90LWEtcmVhbC1rZXktanVzdC1hLXRlc3Q=")).toBe("#5 0.2 ****");
    expect(mask("-----END PRIVATE KEY-----")).toBe("****");
    // Short lines of a value (here "{" and "}") are not masked on their own.
    const json = createMasker(['{\n  "private_key": "abcdefgh1234"\n}']);
    expect(json("{")).toBe("{");
    expect(json('  "private_key": "abcdefgh1234"')).toBe("  ****");
    expect(mask.longest).toBe(pem.length);
  });

  it("replaces every occurrence of each secret, longest first", () => {
    const mask = createMasker(["ghs_secret", "ghs_secret_longer", "abc"]);
    expect(mask("token ghs_secret_longer and ghs_secret, ghs_secret")).toBe(
      "token **** and ****, ****",
    );
    // Too short to mask usefully.
    expect(mask("abc")).toBe("abc");
  });

  it("masks a token in a git error that quotes the remote URL", () => {
    const mask = createMasker(["ghs_16CharactersLong"]);
    expect(
      mask("fatal: unable to access 'https://x-access-token:ghs_16CharactersLong@github.com/'"),
    ).toBe("fatal: unable to access 'https://x-access-token:****@github.com/'");
  });
});

describe("createTail", () => {
  it("keeps the last lines only", () => {
    const tail = createTail(2);
    for (const line of ["a", "b", "c"]) tail.push(line);
    expect(tail.text()).toBe("b\nc");
  });
});
