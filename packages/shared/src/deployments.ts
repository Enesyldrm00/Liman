import { z } from "zod";
import { cursorPageSchema } from "./github.js";
import { DEPLOYMENT_KINDS, DEPLOYMENT_STATUSES } from "./status.js";

// Deploy history, rollback and redeploy (ROADMAP 1.5, section 10).

export const deploymentSchema = z.object({
  id: z.uuid(),
  appId: z.uuid(),
  buildId: z.uuid(),
  kind: z.enum(DEPLOYMENT_KINDS),
  status: z.enum(DEPLOYMENT_STATUSES),
  imageRef: z.string(),
  errorMessage: z.string().nullable(),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
  /** The deployed build's commit, so the history can say which version it was. */
  commitSha: z.string(),
  commitMessage: z.string().nullable(),
});
export type Deployment = z.infer<typeof deploymentSchema>;

export const deploymentPageSchema = cursorPageSchema(deploymentSchema);
export type DeploymentPage = z.infer<typeof deploymentPageSchema>;

/** `?cursor=` for the deploy history: the ID of the last deployment of the previous page. */
export const deploymentCursorSchema = z.uuid("Invalid cursor");

/**
 * `POST /api/apps/:id/deployments`. A rollback deploys an earlier successful build's image;
 * a redeploy deploys the live one again. Both use the env as it is now (ADR-0009).
 */
export const createDeploymentBodySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("rollback"), buildId: z.uuid() }).strict(),
  z.object({ kind: z.literal("redeploy") }).strict(),
]);
export type CreateDeploymentBody = z.infer<typeof createDeploymentBodySchema>;
