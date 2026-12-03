import { apps, builds, githubInstallations, type Database } from "@liman/db";
import type { GitHubApp } from "@liman/github";
import { and, eq, isNull } from "drizzle-orm";
import { Router } from "express";
import type { Redis } from "ioredis";
import { replaceQueuedBuild, startBuilds } from "../builds/enqueue.js";
import { hitRateLimit, sendRateLimited } from "../middleware/rate-limit.js";
import { requireAuth } from "../middleware/session.js";
import type { PipelineQueue } from "../queue.js";
import { ownedApp, sendDeleting } from "./apps.js";
import { toApiBuild } from "./builds.js";
import { callGitHub, ownedInstallation, sendError } from "./helpers.js";

// Manual build (ROADMAP 1.7, section 10): builds the head of the app's branch without a
// push. Deploys a new app before its first push, and retries a commit whose build failed
// for a passing reason (the push replay guard never builds the same commit twice).

export interface ManualBuildRouteDeps {
  db: Database;
  redis: Redis;
  githubApp: GitHubApp;
  pipeline: PipelineQueue;
}

/** One manual build per app per 10 seconds (section 10). */
export const MANUAL_BUILD_LIMIT = { limit: 1, windowSeconds: 10 } as const;

export function manualBuildRouter(deps: ManualBuildRouteDeps): Router {
  const { db, redis, githubApp, pipeline } = deps;
  const router = Router();

  router.post("/apps/:id/builds", requireAuth, async (req, res) => {
    const app = await ownedApp(db, req, res);
    if (!app) return;
    if (app.status !== "active") {
      sendDeleting(res);
      return;
    }
    // 404, 403 or 409 (suspended, or uninstalled while apps still use it: ADR-0021).
    const installation = await ownedInstallation(db, req, res, app.installationRef);
    if (!installation) return;

    // Counted per app, after the ownership checks: nobody else can use up this app's
    // window, and a double click does not reach GitHub twice.
    const hit = await hitRateLimit(
      redis,
      "manual-build",
      app.id,
      MANUAL_BUILD_LIMIT.limit,
      MANUAL_BUILD_LIMIT.windowSeconds,
    );
    if (!hit.allowed) {
      sendRateLimited(res, hit.retryAfterSeconds);
      return;
    }

    // By repository ID: the stored name is for display and may belong to a different
    // repository after a rename. This also proves the installation can still read it.
    const { installationId } = installation;
    const repo = await callGitHub(req, res, async () => ({
      found: await githubApp.findInstalledRepo(installationId, app.repoId),
    }));
    if (!repo) return;
    if (!repo.found) {
      sendError(res, 409, "conflict", "The repository is no longer in this installation");
      return;
    }
    const repoFullName = repo.found.fullName;
    const head = await callGitHub(req, res, async () => ({
      found: await githubApp.getBranch(installationId, repoFullName, app.branch),
    }));
    if (!head) return;
    // GitHub redirects a renamed branch to its new name; only the exact name counts.
    if (head.found?.name !== app.branch) {
      sendError(res, 409, "conflict", "The app's branch no longer exists in the repository");
      return;
    }
    const commit = head.found;

    const result = await db.transaction(async (tx) => {
      // Same lock as a push: a DELETE cannot mark the app `deleting` halfway through, and
      // a concurrent push for the app waits, so only one `queued` build is left. The app
      // is checked again under the lock: it may have changed during the GitHub calls.
      const [locked] = await tx
        .select({ status: apps.status, branch: apps.branch, repoId: apps.repoId })
        .from(apps)
        .where(eq(apps.id, app.id))
        .for("no key update");
      if (locked?.status !== "active") return "deleting" as const;
      // A PATCH moved the app to another branch: this commit is no longer its code, and
      // a push build of the new branch must not be cancelled for it.
      if (locked.branch !== app.branch || locked.repoId !== app.repoId) {
        return "changed" as const;
      }
      // Suspended or uninstalled meanwhile; held like the app creation does.
      const [usable] = await tx
        .select({ id: githubInstallations.id })
        .from(githubInstallations)
        .where(
          and(eq(githubInstallations.id, installation.id), isNull(githubInstallations.suspendedAt)),
        )
        .for("key share");
      if (!usable) return "suspended" as const;

      const replaced = await replaceQueuedBuild(tx, {
        appId: app.id,
        trigger: "manual",
        commitSha: commit.commitSha,
        commitMessage: commit.commitMessage,
        commitAuthor: commit.commitAuthor,
        deliveryId: null,
      });
      const [build] = await tx.select().from(builds).where(eq(builds.id, replaced.buildId));
      if (!build) throw new Error("manual build insert returned no row");
      return { build, cancelFlags: replaced.cancelFlags };
    });
    if (result === "deleting") {
      sendDeleting(res);
      return;
    }
    if (result === "changed") {
      sendError(
        res,
        409,
        "conflict",
        "The app's branch changed while the build started; try again",
      );
      return;
    }
    if (result === "suspended") {
      sendError(res, 409, "conflict", "Installation is suspended on GitHub");
      return;
    }

    await startBuilds({ redis, pipeline }, req.log, [result.build.id], result.cancelFlags);
    req.log.info(
      { appId: app.id, buildId: result.build.id, cancelFlags: result.cancelFlags.length },
      "manual build queued",
    );
    res.status(202).json(toApiBuild(result.build));
  });

  return router;
}
