// Test helpers: a migrated Postgres container and rows to build from.
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  apps,
  builds,
  createDb,
  createEnvCipher,
  deployments,
  githubInstallations,
  runMigrations,
  users,
  type DbClient,
} from "@liman/db";
import type { BuildStatus } from "@liman/shared";
import { eq, sql } from "drizzle-orm";
import { createSecretKey, randomBytes } from "node:crypto";

export const PG_IMAGE = "postgres:18.6-alpine";
export const REDIS_IMAGE = "redis:8.10.3-alpine";

export interface TestDb {
  container: StartedPostgreSqlContainer;
  client: DbClient;
  stop(): Promise<void>;
}

export async function startTestDb(): Promise<TestDb> {
  const container = await new PostgreSqlContainer(PG_IMAGE).start();
  const client = createDb(container.getConnectionUri());
  await runMigrations(client.db);
  return {
    container,
    client,
    async stop() {
      await client.close();
      await container.stop();
    },
  };
}

export async function truncateAll(client: DbClient): Promise<void> {
  await client.db.execute(
    sql`truncate users, sessions, github_installations, apps, env_vars, builds, build_logs, deployments, webhook_deliveries cascade`,
  );
}

/** Encrypts and decrypts env values in tests; a fresh random key per test run. */
export const testEnvCipher = createEnvCipher(createSecretKey(randomBytes(32)));

let counter = 0;

/** A user, an installation and an app on repo `repoId`. */
export async function seedApp(
  client: DbClient,
  options: { repoId?: number; suspended?: boolean; status?: "active" | "deleting" } = {},
) {
  counter += 1;
  const [user] = await client.db
    .insert(users)
    .values({ githubId: 1000 + counter, login: `user-${String(counter)}` })
    .returning();
  if (!user) throw new Error("no user");
  const [installation] = await client.db
    .insert(githubInstallations)
    .values({
      installationId: 50_000 + counter,
      ownerId: user.id,
      accountLogin: user.login,
      accountType: "User",
      suspendedAt: options.suspended ? new Date() : null,
    })
    .returning();
  if (!installation) throw new Error("no installation");
  const [app] = await client.db
    .insert(apps)
    .values({
      ownerId: user.id,
      installationRef: installation.id,
      name: `App ${String(counter)}`,
      subdomain: `app-${String(counter)}`,
      repoId: options.repoId ?? 700 + counter,
      repoFullName: `enes/app-${String(counter)}`,
      branch: "main",
      port: 3000,
      healthPath: "/healthz",
      status: options.status ?? "active",
    })
    .returning();
  if (!app) throw new Error("no app");
  return { user, installation, app };
}

export async function seedBuild(
  client: DbClient,
  appId: string,
  options: { status?: BuildStatus; commitSha?: string; secondsAgo?: number } = {},
) {
  const ago = sql`now() - make_interval(secs => ${options.secondsAgo ?? 0})`;
  const [build] = await client.db
    .insert(builds)
    .values({
      appId,
      trigger: "push",
      commitSha: options.commitSha ?? "a".repeat(40),
      status: options.status ?? "queued",
      queuedAt: ago,
      ...(options.status && options.status !== "queued"
        ? { startedAt: ago, heartbeatAt: ago }
        : {}),
    })
    .returning();
  if (!build) throw new Error("no build");
  return build;
}

export async function getBuild(client: DbClient, id: string) {
  const [row] = await client.db.select().from(builds).where(eq(builds.id, id));
  if (!row) throw new Error(`build ${id} not found`);
  return row;
}

export async function deploymentsOf(client: DbClient, appId: string) {
  return client.db
    .select()
    .from(deployments)
    .where(eq(deployments.appId, appId))
    .orderBy(deployments.createdAt);
}

export const digestRef = (appId: string, hex = "b") =>
  `localhost:5000/liman/app-${appId}@sha256:${hex.repeat(64)}`;

/** A `pending` rollback or redeploy of `buildId`, asked for `secondsAgo`. */
export async function seedRequest(
  client: DbClient,
  appId: string,
  buildId: string,
  options: { kind?: "rollback" | "redeploy"; secondsAgo?: number; imageRef?: string } = {},
) {
  const [row] = await client.db
    .insert(deployments)
    .values({
      appId,
      buildId,
      kind: options.kind ?? "rollback",
      imageRef: options.imageRef ?? digestRef(appId),
      createdAt: sql`now() - make_interval(secs => ${options.secondsAgo ?? 0})`,
    })
    .returning();
  if (!row) throw new Error("no deployment");
  return row;
}
