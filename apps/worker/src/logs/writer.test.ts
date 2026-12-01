/**
 * The build log writer against a real Postgres (ROADMAP section 11): numbering, batching,
 * "stored before published", the line limit, masking and the `end` message.
 */
import { buildLogs, builds } from "@liman/db";
import { buildLogChannel, buildLogMessageSchema, type BuildLogMessage } from "@liman/shared";
import { asc, eq } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { seedApp, seedBuild, startTestDb, truncateAll, type TestDb } from "../test/db.js";
import { createBuildLogs, logLimitMessage, type LogPublisher } from "./writer.js";

let testDb: TestDb;

beforeAll(async () => {
  testDb = await startTestDb();
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await truncateAll(testDb.client);
});

interface Published {
  channel: string;
  message: BuildLogMessage;
  /** Rows of the build in `build_logs` at the moment of publishing. */
  storedRows: number;
}

/** Records what is published, and how many lines the table held at that moment. */
function recordingPublisher(buildId: string) {
  const published: Published[] = [];
  const publisher: LogPublisher = {
    async publish(channel, message) {
      const storedRows = (await storedLines(buildId)).length;
      published.push({
        channel,
        message: buildLogMessageSchema.parse(JSON.parse(message)),
        storedRows,
      });
      return 1;
    },
  };
  return { published, publisher };
}

const storedLines = (buildId: string) =>
  testDb.client.db
    .select()
    .from(buildLogs)
    .where(eq(buildLogs.buildId, buildId))
    .orderBy(asc(buildLogs.seq));

async function newBuild() {
  const { app } = await seedApp(testDb.client);
  return seedBuild(testDb.client, app.id, { status: "building" });
}

const logs = (
  publisher: LogPublisher,
  extra: { flushMs?: number; batchSize?: number; maxLines?: number } = {},
) =>
  createBuildLogs({
    db: testDb.client.db,
    publisher,
    logger: pino({ level: "silent" }),
    flushMs: 20,
    ...extra,
  });

const lineMessages = (published: Published[]) =>
  published.flatMap((p) => (p.message.type === "lines" ? [p] : []));

describe("build log writer", () => {
  it("numbers lines per build and stores them before publishing", async () => {
    const build = await newBuild();
    const { published, publisher } = recordingPublisher(build.id);
    const writer = logs(publisher, { batchSize: 3 }).open(build.id);
    for (let i = 1; i <= 7; i += 1) writer.log(i % 2 ? "stdout" : "stderr", `line ${String(i)}`);
    await writer.close();

    const rows = await storedLines(build.id);
    expect(rows.map((r) => [r.seq, r.stream, r.line])).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((i) => [i, i % 2 ? "stdout" : "stderr", `line ${String(i)}`]),
    );
    // Three batches (3 + 3 + 1); each was in the table when it was published.
    const batches = lineMessages(published);
    expect(batches.map((p) => (p.message.type === "lines" ? p.message.lines.length : 0))).toEqual([
      3, 3, 1,
    ]);
    let seen = 0;
    for (const batch of batches) {
      if (batch.message.type !== "lines") continue;
      seen += batch.message.lines.length;
      expect(batch.storedRows).toBeGreaterThanOrEqual(seen);
      expect(batch.channel).toBe(buildLogChannel(build.id));
    }
  });

  it("writes a small batch after the flush interval without waiting for close", async () => {
    const build = await newBuild();
    const { published, publisher } = recordingPublisher(build.id);
    const writer = logs(publisher, { flushMs: 30 }).open(build.id);
    writer.log("stdout", "only line");
    await expect.poll(() => lineMessages(published).length, { timeout: 2_000 }).toBe(1);
    expect((await storedLines(build.id)).map((r) => r.line)).toEqual(["only line"]);
    await writer.close();
  });

  it("publishes end with the final status after the last lines", async () => {
    const build = await newBuild();
    const { published, publisher } = recordingPublisher(build.id);
    const writer = logs(publisher).open(build.id);
    writer.log("stdout", "almost done");
    await testDb.client.db
      .update(builds)
      .set({ status: "failed", failedStage: "building" })
      .where(eq(builds.id, build.id));
    await writer.close();

    expect(published.map((p) => p.message.type)).toEqual(["lines", "end"]);
    expect(published.at(-1)?.message).toEqual({ type: "end", status: "failed" });
    // Lines after close are dropped (a killed process may still print).
    writer.log("stdout", "late");
    await writer.close();
    expect((await storedLines(build.id)).map((r) => r.line)).toEqual(["almost done"]);
    expect(published).toHaveLength(2);
  });

  it("does not publish end while the build is not final", async () => {
    const build = await newBuild();
    const { published, publisher } = recordingPublisher(build.id);
    await logs(publisher).open(build.id).close();
    expect(published).toEqual([]);
  });

  it("keeps at most maxLines lines plus one warning", async () => {
    const build = await newBuild();
    const { publisher } = recordingPublisher(build.id);
    const writer = logs(publisher, { maxLines: 5, batchSize: 2 }).open(build.id);
    for (let i = 1; i <= 50; i += 1) writer.log("stdout", `line ${String(i)}`);
    await writer.close();
    const rows = await storedLines(build.id);
    expect(rows.map((r) => r.line)).toEqual([
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      logLimitMessage(5),
    ]);
    expect(rows.at(-1)?.stream).toBe("system");
  });

  it("masks secrets added after opening, and replaces NUL bytes", async () => {
    const build = await newBuild();
    const { published, publisher } = recordingPublisher(build.id);
    const writer = logs(publisher).open(build.id);
    writer.addSecrets(["s3cret-value"]);
    writer.log("stdout", "DB password is s3cret-value!");
    writer.log("stdout", "bin\u0000ary");
    await writer.close();
    const rows = await storedLines(build.id);
    expect(rows.map((r) => r.line)).toEqual(["DB password is ****!", "bin�ary"]);
    expect(JSON.stringify(published)).not.toContain("s3cret-value");
  });

  it("does not publish lines that could not be stored, and carries on", async () => {
    const build = await newBuild();
    const { published, publisher } = recordingPublisher(build.id);
    // A build ID without a row: the foreign key rejects the insert.
    const missing = "00000000-0000-4000-8000-000000000000";
    const logged: string[] = [];
    const writer = createBuildLogs({
      db: testDb.client.db,
      publisher,
      logger: pino({ level: "warn" }, { write: (chunk: string) => logged.push(chunk) }),
      batchSize: 1,
    }).open(missing);
    writer.log("stdout", "lost line with build output");
    await writer.close();
    expect(published).toEqual([]);
    // The failed query's parameters are the lines: only the Postgres error code is logged.
    expect(logged.join("")).toContain("could not store build log lines");
    expect(logged.join("")).toContain("23503");
    expect(logged.join("")).not.toContain("lost line with build output");

    const ok = logs(publisher, { batchSize: 1 }).open(build.id);
    ok.log("stdout", "kept");
    await ok.close();
    expect((await storedLines(build.id)).map((r) => r.line)).toEqual(["kept"]);
  });

  it("keeps the build going when publishing fails", async () => {
    const build = await newBuild();
    const failing: LogPublisher = { publish: () => Promise.reject(new Error("redis down")) };
    const writer = logs(failing, { batchSize: 1 }).open(build.id);
    writer.log("stdout", "one");
    writer.log("stdout", "two");
    await expect(writer.close()).resolves.toBeUndefined();
    expect((await storedLines(build.id)).map((r) => r.seq)).toEqual([1, 2]);
  });
});
