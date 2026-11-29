import { createPrivateKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

/**
 * Env schema for `GITHUB_APP_PRIVATE_KEY_PATH`: a path to the App's RSA private key in PEM
 * form, read and parsed at startup. A missing or broken key fails there instead of at the
 * first GitHub call. Relative paths resolve against the working directory. The key itself
 * never appears in an error message. Used by the api and the worker.
 */
export const privateKeyFileSchema = z.string().transform((path, ctx): KeyObject => {
  let pem: string;
  try {
    pem = readFileSync(resolve(path), "utf8");
  } catch {
    ctx.addIssue({ code: "custom", message: "Cannot read the file" });
    return z.NEVER;
  }
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType === "rsa") {
      return key;
    }
  } catch {
    // Reported below; the parser's message could quote part of the file.
  }
  ctx.addIssue({ code: "custom", message: "Must be an RSA private key in PEM form" });
  return z.NEVER;
});
