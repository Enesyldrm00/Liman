/** The per-app deploy lock against a real Postgres (ROADMAP section 8, ADR-0004). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestDb, type TestDb } from "../test/db.js";
import { AbortedError } from "./errors.js";
import { acquireAppLock, isAppLockFree } from "./deploy-lock.js";

let testDb: TestDb;
const APP = "5b0f3c1e-1d2a-4c55-9a8e-0e6f3b2a7c01";
const OTHER = "5b0f3c1e-1d2a-4c55-9a8e-0e6f3b2a7c02";
const never = () => new AbortController().signal;

beforeAll(async () => {
  testDb = await startTestDb();
});

afterAll(async () => {
  await testDb.stop();
});

describe("app deploy lock", () => {
  it("lets one holder in at a time per app and wakes the next one on release", async () => {
    const first = await acquireAppLock(testDb.client.pool, APP, { signal: never() });
    expect(await isAppLockFree(testDb.client.pool, APP)).toBe(false);
    // Another app is not blocked.
    const other = await acquireAppLock(testDb.client.pool, OTHER, { signal: never() });
    await other.release();

    let waited = 0;
    let acquired = false;
    const second = acquireAppLock(testDb.client.pool, APP, {
      signal: never(),
      pollMs: 20,
      onWait: () => {
        waited += 1;
      },
    }).then((lock) => {
      acquired = true;
      return lock;
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(acquired).toBe(false);
    expect(waited).toBe(1);

    await first.release();
    await first.release(); // twice is harmless
    const lock = await second;
    expect(acquired).toBe(true);
    await lock.release();
    expect(await isAppLockFree(testDb.client.pool, APP)).toBe(true);
  });

  it("stops waiting when the signal is aborted, and returns the connection", async () => {
    const holder = await acquireAppLock(testDb.client.pool, APP, { signal: never() });
    const controller = new AbortController();
    const waiting = acquireAppLock(testDb.client.pool, APP, {
      signal: controller.signal,
      pollMs: 20,
    });
    setTimeout(() => {
      controller.abort("shutdown");
    }, 60);
    await expect(waiting).rejects.toBeInstanceOf(AbortedError);
    await holder.release();
    expect(testDb.client.pool.totalCount - testDb.client.pool.idleCount).toBe(0);
  });

  it("is gone when the holding connection dies (a crashed worker)", async () => {
    const lock = await acquireAppLock(testDb.client.pool, APP, { signal: never() });
    expect(await isAppLockFree(testDb.client.pool, APP)).toBe(false);
    await testDb.client.pool.query(
      "select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and pid <> pg_backend_pid()",
    );
    await expect.poll(() => isAppLockFree(testDb.client.pool, APP)).toBe(true);
    // Releasing the broken lock does not throw and drops the dead connection.
    await lock.release();
    expect(testDb.client.pool.totalCount - testDb.client.pool.idleCount).toBe(0);
  });
});
