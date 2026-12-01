import { envVars, type Database, type EnvCipher } from "@liman/db";
import { asc, eq } from "drizzle-orm";

/**
 * The app's decrypted env, key → value. A build does not get it (env is for run time only,
 * ADR-0009); its values are masked in the build log, because the output can still contain
 * one (e.g. a value also committed in the repository). The deploy reads it again and gives
 * it to the container, so a deploy always runs with the env as it is at that moment.
 * Throws `EnvDecryptError` on a wrong key.
 */
export async function loadEnv(
  db: Database,
  cipher: EnvCipher,
  appId: string,
): Promise<Record<string, string>> {
  const rows = await db
    .select({ key: envVars.key, valueEnc: envVars.valueEnc })
    .from(envVars)
    .where(eq(envVars.appId, appId))
    .orderBy(asc(envVars.key));
  const env: Record<string, string> = {};
  for (const row of rows) {
    env[row.key] = cipher.decrypt(appId, row.key, row.valueEnc);
  }
  return env;
}

/** Just the values of {@link loadEnv}, for masking build output (ROADMAP sections 11, 13). */
export async function loadEnvSecrets(
  db: Database,
  cipher: EnvCipher,
  appId: string,
): Promise<string[]> {
  return Object.values(await loadEnv(db, cipher, appId));
}
