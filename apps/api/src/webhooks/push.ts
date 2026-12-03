import { apps, builds, githubInstallations, webhookDeliveries, type Database } from "@liman/db";
import { and, asc, eq } from "drizzle-orm";
import { replaceQueuedBuild } from "../builds/enqueue.js";
import { branchOf, type PushEvent } from "./events.js";

export type PushResult =
  /** Nothing to do: tag, branch deletion, or no active app on this repo and branch. */
  | { kind: "ignored"; reason: "not_a_branch" | "branch_deleted" | "no_matching_app" }
  /** This delivery ID was handled before (ROADMAP section 8, scenario 7). */
  | { kind: "duplicate" }
  | {
      kind: "queued";
      /** New `queued` builds, one per matching app; enqueue these after the commit. */
      buildIds: string[];
      /** Active builds of those apps that should stop: set their cancel flags. */
      cancelFlags: string[];
      /** Apps skipped because this commit was already built for them from a push. */
      alreadyBuilt: number;
    };

/**
 * Turns a verified push into builds (ROADMAP 1.2). The delivery row, the builds and the
 * cancellation of older `queued` builds are one transaction: either all of it happens or
 * none, and a repeated delivery hits the primary key of `webhook_deliveries`. Flags and
 * queue jobs need Redis and are left to the caller, after the commit.
 */
export async function handlePush(
  db: Database,
  deliveryId: string,
  push: PushEvent,
): Promise<PushResult> {
  const branch = branchOf(push.ref);
  if (branch === null) {
    return { kind: "ignored", reason: "not_a_branch" };
  }
  if (push.deleted) {
    return { kind: "ignored", reason: "branch_deleted" };
  }

  return db.transaction(async (tx) => {
    // Every app on this repository and branch, through an installation with this GitHub
    // ID (ROADMAP section 8, scenario 9: two apps on one branch get a build each). The
    // installation check keeps a delivery for installation A from building an app that
    // was set up through installation B on the same repository. Locked, in a fixed
    // order: a concurrent DELETE cannot mark one `deleting` halfway through, and two
    // deliveries for the same commit cannot both pass the "already built" check below.
    const matching = await tx
      .select({ id: apps.id })
      .from(apps)
      .innerJoin(githubInstallations, eq(githubInstallations.id, apps.installationRef))
      .where(
        and(
          eq(apps.repoId, push.repository.id),
          eq(apps.branch, branch),
          eq(apps.status, "active"),
          eq(githubInstallations.installationId, push.installation.id),
        ),
      )
      .orderBy(asc(apps.id))
      .for("no key update", { of: apps });
    if (matching.length === 0) {
      return { kind: "ignored", reason: "no_matching_app" } as const;
    }

    const recorded = await tx
      .insert(webhookDeliveries)
      .values({ deliveryId, event: "push" })
      .onConflictDoNothing()
      .returning({ deliveryId: webhookDeliveries.deliveryId });
    if (recorded.length === 0) {
      return { kind: "duplicate" } as const;
    }

    const commitMessage = push.head_commit?.message ?? null;
    const commitAuthor = push.head_commit?.author.username ?? push.head_commit?.author.name ?? null;

    const buildIds: string[] = [];
    const cancelFlags: string[] = [];
    let alreadyBuilt = 0;
    for (const app of matching) {
      // Replay guard (approved park item): the delivery ID is not covered by the
      // signature, so a signed body re-sent with a fresh ID must not start a second
      // build of the same commit. A deliberate rebuild is the manual build (1.7).
      const [existing] = await tx
        .select({ id: builds.id })
        .from(builds)
        .where(
          and(
            eq(builds.appId, app.id),
            eq(builds.commitSha, push.after),
            eq(builds.trigger, "push"),
          ),
        )
        .limit(1);
      if (existing) {
        alreadyBuilt += 1;
        continue;
      }

      const replaced = await replaceQueuedBuild(tx, {
        appId: app.id,
        trigger: "push",
        commitSha: push.after,
        commitMessage,
        commitAuthor,
        deliveryId,
      });
      buildIds.push(replaced.buildId);
      cancelFlags.push(...replaced.cancelFlags);
    }
    return { kind: "queued", buildIds, cancelFlags, alreadyBuilt } as const;
  });
}
