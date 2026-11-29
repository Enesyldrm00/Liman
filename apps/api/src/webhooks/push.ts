import { apps, builds, githubInstallations, webhookDeliveries, type Database } from "@liman/db";
import { WORKER_CANCELLABLE_BUILD_STATUSES } from "@liman/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { branchOf, type PushEvent } from "./events.js";

/** Commit messages are for display; a longer one is cut so a row stays small. */
export const COMMIT_MESSAGE_MAX_LENGTH = 2000;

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

    const commitMessage = push.head_commit?.message.slice(0, COMMIT_MESSAGE_MAX_LENGTH) ?? null;
    const commitAuthor = push.head_commit?.author.username ?? push.head_commit?.author.name ?? null;

    const buildIds: string[] = [];
    const cancelFlags: string[] = [];
    let alreadyBuilt = 0;
    for (const app of matching) {
      // Replay guard (approved park item): the delivery ID is not covered by the
      // signature, so a signed body re-sent with a fresh ID must not start a second
      // build of the same commit. A deliberate rebuild is the manual build (1.5).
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

      // Scenario 1: a newer push makes the waiting build pointless. Conditional on the
      // status, so a build the worker claimed meanwhile is not touched here.
      await tx
        .update(builds)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(and(eq(builds.appId, app.id), eq(builds.status, "queued")));

      // Scenario 2: builds already running get a cancel flag after the commit. A build in
      // `deploying` is left alone and finishes (scenario 3).
      const running = await tx
        .select({ id: builds.id })
        .from(builds)
        .where(
          and(eq(builds.appId, app.id), inArray(builds.status, WORKER_CANCELLABLE_BUILD_STATUSES)),
        );
      cancelFlags.push(...running.map((row) => row.id));

      const [build] = await tx
        .insert(builds)
        .values({
          appId: app.id,
          trigger: "push",
          commitSha: push.after,
          commitMessage,
          commitAuthor,
          deliveryId,
        })
        .returning({ id: builds.id });
      if (build) {
        buildIds.push(build.id);
      }
    }
    return { kind: "queued", buildIds, cancelFlags, alreadyBuilt } as const;
  });
}
