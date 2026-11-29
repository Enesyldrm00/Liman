import { apps, githubInstallations, webhookDeliveries, type Database } from "@liman/db";
import { and, eq, notExists, sql } from "drizzle-orm";
import type { InstallationEvent } from "./events.js";

export type InstallationResult =
  | { kind: "duplicate" }
  /** No Liman row for this installation, or an action Liman does not act on. */
  | { kind: "ignored" }
  | { kind: "deleted" }
  /** Removed on GitHub but apps still use it: kept and marked unusable (ADR-0021). */
  | { kind: "kept_for_apps" }
  | { kind: "suspended" }
  | { kind: "unsuspended" };

const ACTED_ON = new Set(["deleted", "suspend", "unsuspend"]);

/**
 * Applies `installation` events to rows Liman already has (ROADMAP 1.2, ADR-0021). A new
 * installation (`created`) is not inserted here: rows come only from the user's own
 * `GET /user/installations` at sign-in, and the setup redirect after installing already
 * goes through sign-in (ADR-0002). The payload is trusted for the facts it states,
 * since its signature was checked, but it says nothing about which Liman user owns it.
 */
export async function handleInstallationEvent(
  db: Database,
  deliveryId: string,
  event: InstallationEvent,
): Promise<InstallationResult> {
  if (!ACTED_ON.has(event.action)) {
    return { kind: "ignored" };
  }
  const installationId = event.installation.id;

  return db.transaction(async (tx) => {
    // Locked first, like the sign-in sync does: an app being created for this row holds
    // a key-share lock, so this waits for it and the statements below see the new app.
    const [row] = await tx
      .select({ id: githubInstallations.id })
      .from(githubInstallations)
      .where(eq(githubInstallations.installationId, installationId))
      .for("update");
    if (!row) {
      return { kind: "ignored" } as const;
    }

    const recorded = await tx
      .insert(webhookDeliveries)
      .values({ deliveryId, event: "installation" })
      .onConflictDoNothing()
      .returning({ deliveryId: webhookDeliveries.deliveryId });
    if (recorded.length === 0) {
      return { kind: "duplicate" } as const;
    }

    if (event.action === "suspend") {
      const at = event.installation.suspended_at ? new Date(event.installation.suspended_at) : null;
      await tx
        .update(githubInstallations)
        .set({ suspendedAt: at && !Number.isNaN(at.getTime()) ? at : new Date() })
        .where(eq(githubInstallations.id, row.id));
      return { kind: "suspended" } as const;
    }
    if (event.action === "unsuspend") {
      await tx
        .update(githubInstallations)
        .set({ suspendedAt: null })
        .where(eq(githubInstallations.id, row.id));
      return { kind: "unsuspended" } as const;
    }

    // deleted: drop the row unless apps use it (`apps.installation_ref` is RESTRICT).
    const removed = await tx
      .delete(githubInstallations)
      .where(
        and(
          eq(githubInstallations.id, row.id),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(apps)
              .where(eq(apps.installationRef, row.id)),
          ),
        ),
      )
      .returning({ id: githubInstallations.id });
    if (removed.length > 0) {
      return { kind: "deleted" } as const;
    }
    // Apps keep running, but nothing new can happen through this installation: GitHub
    // sends no pushes for it and refuses its tokens. Marked like a suspension, so the
    // API and the panel already treat it as unusable (409).
    await tx
      .update(githubInstallations)
      .set({ suspendedAt: sql`coalesce(${githubInstallations.suspendedAt}, now())` })
      .where(eq(githubInstallations.id, row.id));
    return { kind: "kept_for_apps" } as const;
  });
}
