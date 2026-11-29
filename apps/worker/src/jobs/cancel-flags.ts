import { buildCancelKey } from "@liman/shared";
import type { Redis } from "ioredis";
import type { CancelFlags } from "../pipeline/run-build.js";

/** Cancel flags in Redis, written by the API (ROADMAP section 9, scenario 2). */
export function createCancelFlags(redis: Pick<Redis, "exists">): CancelFlags {
  return {
    isSet: async (buildId) => (await redis.exists(buildCancelKey(buildId))) === 1,
  };
}
