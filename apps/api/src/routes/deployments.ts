import { apps, builds, deployments, safeError, type Database } from "@liman/db";
import {
  createDeploymentBodySchema,
  deploymentCursorSchema,
  type Deployment,
  type DeploymentPage,
} from "@liman/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/session.js";
import type { PipelineQueue } from "../queue.js";
import { ownedApp, sendDeleting } from "./apps.js";
import { sendError, sendValidation } from "./helpers.js";

// Deploy history, rollback and redeploy (ROADMAP 1.5, section 10). The API only records a
// `pending` deployment and queues a `deploy` job; the worker does the deploy (section 5).

export interface DeploymentRouteDeps {
  db: Database;
  pipeline: PipelineQueue;
}

export const DEPLOYMENT_PAGE_SIZE = 20;

const listQuerySchema = z.object({ cursor: deploymentCursorSchema.optional() });

const columns = {
  deployment: deployments,
  commitSha: builds.commitSha,
  commitMessage: builds.commitMessage,
};

type Row = {
  deployment: typeof deployments.$inferSelect;
  commitSha: string;
  commitMessage: string | null;
};

export function toApiDeployment(row: Row): Deployment {
  const d = row.deployment;
  return {
    id: d.id,
    appId: d.appId,
    buildId: d.buildId,
    kind: d.kind,
    status: d.status,
    imageRef: d.imageRef,
    errorMessage: d.errorMessage,
    createdAt: d.createdAt.toISOString(),
    finishedAt: d.finishedAt?.toISOString() ?? null,
    commitSha: row.commitSha,
    commitMessage: row.commitMessage,
  };
}

/** Why a rollback or redeploy cannot be recorded; answered with 404 or 409. */
type Refusal = { status: 404 | 409; message: string };

export function deploymentsRouter(deps: DeploymentRouteDeps): Router {
  const { db, pipeline } = deps;
  const router = Router();

  /** Newest first. The cursor is the last deployment's ID; ties on `created_at` go by ID. */
  router.get("/apps/:id/deployments", requireAuth, async (req, res) => {
    const app = await ownedApp(db, req, res);
    if (!app) return;
    const query = listQuerySchema.safeParse(req.query);
    if (!query.success) {
      sendValidation(res, "Invalid cursor", query.error);
      return;
    }
    const cursor = query.data.cursor;
    // Compared in SQL against the cursor row: JavaScript dates would lose the microseconds.
    const after = cursor
      ? sql`(${deployments.createdAt}, ${deployments.id}) < (select d.created_at, d.id from deployments d where d.id = ${cursor} and d.app_id = ${app.id})`
      : undefined;
    const rows = await db
      .select(columns)
      .from(deployments)
      .innerJoin(builds, eq(builds.id, deployments.buildId))
      .where(and(eq(deployments.appId, app.id), after))
      .orderBy(desc(deployments.createdAt), desc(deployments.id))
      .limit(DEPLOYMENT_PAGE_SIZE + 1);
    const items = rows.slice(0, DEPLOYMENT_PAGE_SIZE);
    const last = items.at(-1);
    const body: DeploymentPage = {
      items: items.map(toApiDeployment),
      nextCursor: rows.length > DEPLOYMENT_PAGE_SIZE && last ? last.deployment.id : null,
    };
    res.json(body);
  });

  /**
   * Records a `pending` rollback or redeploy and queues its job (202). The worker deploys
   * it with the env as it is now (ADR-0009). One rollback or redeploy per app at a time:
   * a second click while one is pending is a 409, not a second deploy.
   */
  router.post("/apps/:id/deployments", requireAuth, async (req, res) => {
    const app = await ownedApp(db, req, res);
    if (!app) return;
    const body = createDeploymentBodySchema.safeParse(req.body);
    if (!body.success) {
      sendValidation(res, "Invalid deployment request", body.error);
      return;
    }
    const request = body.data;

    const result = await db.transaction(async (tx): Promise<Refusal | "deleting" | Row> => {
      // Locks the app row: two requests for the same app run one after the other, so the
      // "already pending" check holds, and a DELETE cannot slip in (same lock as env PUT).
      const [locked] = await tx
        .select({ status: apps.status })
        .from(apps)
        .where(eq(apps.id, app.id))
        .for("no key update");
      if (locked?.status !== "active") return "deleting";

      const [pending] = await tx
        .select({ id: deployments.id })
        .from(deployments)
        .where(
          and(
            eq(deployments.appId, app.id),
            eq(deployments.status, "pending"),
            inArray(deployments.kind, ["rollback", "redeploy"]),
          ),
        )
        .limit(1);
      if (pending) {
        return {
          status: 409,
          message: "A rollback or redeploy of this app is already in progress",
        };
      }

      const [active] = await tx
        .select({ buildId: deployments.buildId, imageRef: deployments.imageRef })
        .from(deployments)
        .where(and(eq(deployments.appId, app.id), eq(deployments.status, "active")));

      let target: { buildId: string; imageRef: string };
      if (request.kind === "redeploy") {
        if (!active)
          return { status: 409, message: "Nothing is live yet, so there is nothing to redeploy" };
        target = active;
      } else {
        const [build] = await tx
          .select({ id: builds.id, status: builds.status, imageRef: builds.imageRef })
          .from(builds)
          .where(and(eq(builds.id, request.buildId), eq(builds.appId, app.id)));
        if (!build) return { status: 404, message: "Build not found in this app" };
        if (build.status !== "succeeded" || build.imageRef === null) {
          return {
            status: 409,
            message: "Only a build that was deployed successfully can be rolled back to",
          };
        }
        if (active?.buildId === build.id) {
          return { status: 409, message: "This build is already live; use redeploy to restart it" };
        }
        target = { buildId: build.id, imageRef: build.imageRef };
      }

      const [created] = await tx
        .insert(deployments)
        .values({
          appId: app.id,
          buildId: target.buildId,
          kind: request.kind,
          imageRef: target.imageRef,
        })
        .returning();
      const [build] = await tx
        .select({ commitSha: builds.commitSha, commitMessage: builds.commitMessage })
        .from(builds)
        .where(eq(builds.id, target.buildId));
      if (!created || !build) throw new Error("deployment insert returned no row");
      return { deployment: created, ...build };
    });

    if (result === "deleting") {
      sendDeleting(res);
      return;
    }
    if ("status" in result) {
      sendError(
        res,
        result.status,
        result.status === 404 ? "not_found" : "conflict",
        result.message,
      );
      return;
    }
    const deploymentId = result.deployment.id;
    try {
      await pipeline.addDeployment(deploymentId);
    } catch (error) {
      // Recorded; the worker's reconciler adds the job after 30 seconds (ROADMAP section 9).
      req.log.warn({ deploymentId, err: safeError(error) }, "could not queue the deployment");
    }
    req.log.info({ appId: app.id, deploymentId, kind: request.kind }, "deployment requested");
    res.status(202).json(toApiDeployment(result));
  });

  return router;
}
