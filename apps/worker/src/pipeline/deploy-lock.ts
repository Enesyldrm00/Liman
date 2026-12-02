import type { DbClient } from "@liman/db";
import { AbortedError, sleep } from "./errors.js";

// Per-app deploy lock (ROADMAP section 8, ADR-0004): one deploy (build, rollback, redeploy
// or cleanup) of an app at a time. A Postgres session-level advisory lock, not a Redis one:
// it lives on one connection, so if the worker dies the connection closes and the lock is
// gone with it, without a TTL to guess.

/** How often a waiting deploy tries the lock again. */
export const LOCK_POLL_MS = 500;

export interface AppLock {
  /** Releases the lock and returns the connection to the pool. Safe to call twice. */
  release(): Promise<void>;
  /**
   * True once the lock's connection broke: Postgres ended the session, so the lock is gone
   * and another worker may hold it now (1.5 review).
   */
  lost(): boolean;
}

/** `pg_try_advisory_lock` takes a bigint; the app ID is hashed into one. */
const LOCK_KEY_SQL = "hashtextextended('liman:deploy:' || $1::text, 0)";

/**
 * Takes the deploy lock of `appId`, waiting while another worker holds it. Polls with
 * `pg_try_advisory_lock` instead of blocking in `pg_advisory_lock`, so `signal` (worker
 * shutdown) can stop the wait. `onWait` is called once if the lock was busy.
 */
export async function acquireAppLock(
  pool: DbClient["pool"],
  appId: string,
  options: { signal: AbortSignal; onWait?: () => void; pollMs?: number },
): Promise<AppLock> {
  const client = await pool.connect();
  // The connection stays checked out for the whole deploy. If Postgres drops it meanwhile
  // the client emits "error", and an unhandled one would end the worker. The lock is gone
  // with the connection; the deploy's next query or `release` notices.
  let broken: Error | undefined;
  const onError = (error: Error) => {
    broken = error;
  };
  client.on("error", onError);
  let waited = false;
  try {
    for (;;) {
      const result = await client.query<{ locked: boolean }>(
        `select pg_try_advisory_lock(${LOCK_KEY_SQL}) as locked`,
        [appId],
      );
      if (result.rows[0]?.locked) break;
      if (!waited) {
        waited = true;
        options.onWait?.();
      }
      await sleep(options.pollMs ?? LOCK_POLL_MS, options.signal);
    }
  } catch (error) {
    client.off("error", onError);
    client.release(broken ?? (error instanceof AbortedError ? undefined : (error as Error)));
    throw error;
  }

  let released = false;
  return {
    lost: () => broken !== undefined,
    async release() {
      if (released) return;
      released = true;
      try {
        if (broken) throw broken;
        await client.query(`select pg_advisory_unlock(${LOCK_KEY_SQL})`, [appId]);
        client.off("error", onError);
        client.release();
      } catch (error) {
        // The connection is broken; destroying it ends the session and the lock with it.
        client.off("error", onError);
        client.release(error as Error);
      }
    },
  };
}

/**
 * Takes the deploy lock of `appId` if it is free right now; null when another worker
 * holds it. The startup reconcile skips such an app: its deploy is under way.
 */
export async function tryAcquireAppLock(
  pool: DbClient["pool"],
  appId: string,
): Promise<AppLock | null> {
  const controller = new AbortController();
  try {
    return await acquireAppLock(pool, appId, {
      signal: controller.signal,
      onWait: () => {
        controller.abort("shutdown");
      },
      pollMs: 0,
    });
  } catch (error) {
    if (error instanceof AbortedError) return null;
    throw error;
  }
}

/**
 * True when nobody holds the deploy lock of `appId` right now. The reaper uses it: a
 * `pending` rollback whose app lock is free has no worker deploying it.
 */
export async function isAppLockFree(pool: DbClient["pool"], appId: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    const result = await client.query<{ locked: boolean }>(
      `select pg_try_advisory_lock(${LOCK_KEY_SQL}) as locked`,
      [appId],
    );
    if (!result.rows[0]?.locked) return false;
    await client.query(`select pg_advisory_unlock(${LOCK_KEY_SQL})`, [appId]);
    return true;
  } finally {
    client.release();
  }
}
