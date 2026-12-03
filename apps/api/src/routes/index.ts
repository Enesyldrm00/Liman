import type { Express } from "express";
import { cookieNames } from "../auth/cookies.js";
import { requireSameOrigin } from "../middleware/origin-check.js";
import { loadSession } from "../middleware/session.js";
import { appsRouter, type AppRouteDeps } from "./apps.js";
import { authRouter, type AuthRouteDeps } from "./auth.js";
import { buildsRouter, type BuildRouteDeps } from "./builds.js";
import { deploymentsRouter, type DeploymentRouteDeps } from "./deployments.js";
import { envRouter, type EnvRouteDeps } from "./env.js";
import { githubRouter, type GitHubRouteDeps } from "./github.js";
import { manualBuildRouter, type ManualBuildRouteDeps } from "./manual-build.js";
import { webhookRouter, type WebhookRouteDeps } from "../webhooks/router.js";

export type ApiDeps = AuthRouteDeps &
  GitHubRouteDeps &
  AppRouteDeps &
  EnvRouteDeps &
  BuildRouteDeps &
  DeploymentRouteDeps &
  ManualBuildRouteDeps &
  WebhookRouteDeps;

/** Mounts everything under `/api`. Pass the result to `createApp({ registerRoutes })`. */
export function apiRoutes(deps: ApiDeps): (app: Express) => void {
  return (app) => {
    // GitHub webhooks first: no Origin, no cookie; the HMAC signature is the check
    // (ADR-0003). Everything after this needs the panel's Origin on writes.
    app.use("/api", webhookRouter(deps));
    // Order matters: reject cross-origin writes before any session lookup or handler runs.
    app.use("/api", requireSameOrigin(deps.config.publicUrl));
    app.use(
      "/api",
      loadSession({
        store: deps.sessions,
        cookieName: cookieNames(deps.config.nodeEnv).session,
        allowedGithubIds: deps.config.allowedGithubIds,
      }),
    );
    app.use("/api", authRouter(deps));
    app.use("/api", githubRouter(deps));
    // Env first: its larger JSON limit must parse /apps/:id/env before the apps router does.
    app.use("/api", envRouter(deps));
    app.use("/api", appsRouter(deps));
    app.use("/api", buildsRouter(deps));
    app.use("/api", manualBuildRouter(deps));
    app.use("/api", deploymentsRouter(deps));
  };
}
