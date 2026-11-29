import { z } from "zod";

// The parts of GitHub's webhook payloads Liman reads. Everything else in the payload is
// ignored; unknown fields are allowed because GitHub adds new ones over time.

const githubId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const pushEventSchema = z.object({
  /** `refs/heads/<branch>` for a branch, `refs/tags/<tag>` for a tag. */
  ref: z.string().max(1000),
  /**
   * Head commit after the push; all zeros when the branch was deleted. SHA-1 only: a
   * repository using SHA-256 object names (64 hex) would be rejected with 400 here.
   */
  after: z.string().regex(/^[0-9a-f]{40}$/),
  /** True when the push deleted the ref. */
  deleted: z.boolean(),
  repository: z.object({ id: githubId }),
  installation: z.object({ id: githubId }),
  head_commit: z
    .object({
      message: z.string(),
      author: z.object({ name: z.string().optional(), username: z.string().optional() }),
    })
    .nullable()
    .optional(),
});
export type PushEvent = z.infer<typeof pushEventSchema>;

/**
 * `X-GitHub-Event` is not covered by the signature, so a signed payload of another event
 * could be re-sent labelled `installation`. The full installation object (with `app_id`
 * and `account`) only appears in installation events; other events carry `{ id }`.
 */
export const installationEventSchema = z.object({
  action: z.string(),
  installation: z.object({
    id: githubId,
    app_id: githubId,
    account: z.object({ id: githubId }),
    suspended_at: z.string().nullable().optional(),
  }),
  sender: z.object({ id: githubId }),
});
export type InstallationEvent = z.infer<typeof installationEventSchema>;

/** `X-GitHub-Delivery`: a GUID today; allow a little room but nothing that is not an ID. */
export const deliveryIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,100}$/);
/** `X-GitHub-Event`, e.g. `push`, `installation_repositories`. */
export const eventNameSchema = z.string().regex(/^[a-z_]{1,64}$/);

const BRANCH_REF_PREFIX = "refs/heads/";

/** The branch a push is for, or null for tags and other refs. */
export function branchOf(ref: string): string | null {
  return ref.startsWith(BRANCH_REF_PREFIX) ? ref.slice(BRANCH_REF_PREFIX.length) : null;
}
