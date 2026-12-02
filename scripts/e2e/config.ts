import { branchNameSchema, nodeEnvSchema, originSchema } from "@liman/shared";
import { z } from "zod";
import { isLocalhostName } from "./http.js";

// The e2e script reads the same `.env` as the stack (ROADMAP section 15) plus a few values of
// its own (E2E_*). Nothing read here is ever printed: the session token and the webhook secret
// are as good as a password.

const envSchema = z.object({
  NODE_ENV: nodeEnvSchema.default("development"),
  LIMAN_PUBLIC_URL: originSchema,
  GITHUB_WEBHOOK_SECRET: z.string().min(20, "GITHUB_WEBHOOK_SECRET is not set"),
  E2E_SESSION: z
    .string()
    .min(1, "E2E_SESSION is not set: copy the liman_session cookie from the panel (README)"),
  E2E_SAMPLE_REPO: z
    .string()
    .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "E2E_SAMPLE_REPO must look like owner/name"),
  /** A branch no real app deploys: every app on the pushed branch builds the commit. */
  E2E_BRANCH: branchNameSchema.default("e2e"),
});

export interface E2eConfig {
  /** Panel origin; the API is under `/api`. */
  publicUrl: string;
  apiUrl: string;
  webhookUrl: string;
  webhookSecret: string;
  /** `Cookie` header value carrying the session. */
  sessionCookie: string;
  /** `owner/name` of the sample app repository. */
  sampleRepo: string;
  /** Branch of the sample repository the scratch apps deploy. */
  branch: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): E2eConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `  ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error(`The e2e settings are incomplete:\n${problems.join("\n")}`);
  }
  const e = parsed.data;
  const origin = new URL(e.LIMAN_PUBLIC_URL);
  if (origin.protocol !== "https:" && !isLocalhostName(origin.hostname)) {
    // The session cookie and signed webhooks would cross the network in clear text.
    throw new Error(
      "LIMAN_PUBLIC_URL must use https:// unless it is on localhost: the e2e script sends " +
        "your session cookie to it",
    );
  }
  // Same names as apps/api/src/auth/cookies.ts: `__Host-` only in production (HTTPS).
  const cookieName = e.NODE_ENV === "production" ? "__Host-liman_session" : "liman_session";
  return {
    publicUrl: e.LIMAN_PUBLIC_URL,
    apiUrl: `${e.LIMAN_PUBLIC_URL}/api`,
    webhookUrl: `${e.LIMAN_PUBLIC_URL}/api/webhooks/github`,
    webhookSecret: e.GITHUB_WEBHOOK_SECRET,
    sessionCookie: `${cookieName}=${e.E2E_SESSION}`,
    sampleRepo: e.E2E_SAMPLE_REPO,
    branch: e.E2E_BRANCH,
  };
}
