import { createHmac, timingSafeEqual } from "node:crypto";

// GitHub signs every delivery with HMAC-SHA256 over the exact bytes it sent, using the
// App's webhook secret, and puts `sha256=<64 hex>` in `X-Hub-Signature-256` (ROADMAP 1.2).
// The check runs on the raw body: re-serialised JSON would differ in whitespace, key order
// or escaping, and then a valid signature would fail (or worse, a parser quirk would let
// two different bodies look the same).

/** `sha256=` and 64 lower-case hex digits; anything else is rejected before comparing. */
const SIGNATURE_PATTERN = /^sha256=([0-9a-f]{64})$/;

/**
 * True when `header` has the shape of a signature. Cheap, and checked before the body is
 * read, so a request that cannot be valid is turned away without buffering up to 25 MB.
 * It proves nothing by itself; {@link verifySignature} does.
 */
export function looksLikeSignature(header: string | undefined): boolean {
  return header !== undefined && SIGNATURE_PATTERN.test(header);
}

/** HMAC-SHA256 of `body`, as GitHub would put it in `X-Hub-Signature-256`. */
export function signBody(secret: string, body: Buffer): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/**
 * True when `header` is GitHub's signature of `body`. Compared in constant time, so the
 * time taken does not reveal how many leading bytes of a guess were right.
 */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  const match = header === undefined ? null : SIGNATURE_PATTERN.exec(header);
  const hex = match?.[1];
  if (!hex) {
    return false;
  }
  const given = Buffer.from(hex, "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  // Both are 32 bytes here (the pattern fixes the length); timingSafeEqual would throw
  // on different lengths, so the check stays even though it cannot fail today.
  return given.length === expected.length && timingSafeEqual(given, expected);
}
