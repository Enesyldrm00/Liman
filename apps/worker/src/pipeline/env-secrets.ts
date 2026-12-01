import { envVars, type Database, type EnvCipher } from "@liman/db";
import { eq } from "drizzle-orm";

/**
 * The app's decrypted env values, for masking build output (ROADMAP sections 11 and 13).
 * A build does not get the env (it is for run time only), but its output can still contain
 * a value, e.g. one that is also committed in the repository; from 1.5 the deploy writes
 * the app container's own output here too. Throws `EnvDecryptError` on a wrong key.
 */
export async function loadEnvSecrets(
  db: Database,
  cipher: EnvCipher,
  appId: string,
): Promise<string[]> {
  const rows = await db
    .select({ key: envVars.key, valueEnc: envVars.valueEnc })
    .from(envVars)
    .where(eq(envVars.appId, appId));
  return rows.map((row) => cipher.decrypt(appId, row.key, row.valueEnc));
}
