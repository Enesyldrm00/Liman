import { ACTIVE_BUILD_STATUSES, type Build, type BuildStatus } from "@liman/shared";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { fetchBuilds } from "../api/endpoints";
import { ErrorMessage, Loading } from "./Status";

const STYLES: Record<BuildStatus, string> = {
  queued: "bg-slate-100 text-slate-800",
  cloning: "bg-sky-100 text-sky-900",
  building: "bg-sky-100 text-sky-900",
  pushing: "bg-sky-100 text-sky-900",
  deploying: "bg-indigo-100 text-indigo-900",
  succeeded: "bg-emerald-100 text-emerald-900",
  failed: "bg-red-100 text-red-900",
  cancelled: "bg-amber-100 text-amber-900",
};

/** `failed (building)` for a failed build, as in ROADMAP Phase 1's definition of done. */
export function BuildStatusBadge({ build }: { build: Pick<Build, "status" | "failedStage"> }) {
  const label =
    build.status === "failed" && build.failedStage ? `failed (${build.failedStage})` : build.status;
  return <span className={`rounded px-1.5 py-0.5 text-xs ${STYLES[build.status]}`}>{label}</span>;
}

const active: ReadonlySet<BuildStatus> = new Set(ACTIVE_BUILD_STATUSES);

export const isActiveBuild = (status: BuildStatus) => active.has(status);

export const shortSha = (sha: string) => sha.slice(0, 7);

/** First line of the commit message, or the SHA when there is none. */
export const commitTitle = (build: Pick<Build, "commitMessage" | "commitSha">) =>
  build.commitMessage?.split("\n")[0] ?? shortSha(build.commitSha);

export const buildsQueryKey = (appId: string) => ["builds", appId] as const;

/**
 * The app's builds, newest first. Refreshes every few seconds while one is running. The
 * deploy history reads the same query to know when a build has finished deploying.
 */
export function useBuilds(appId: string) {
  return useInfiniteQuery({
    queryKey: buildsQueryKey(appId),
    queryFn: ({ pageParam }) => fetchBuilds(appId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    refetchInterval: (query) => (hasActiveBuild(query.state.data?.pages) ? 3_000 : false),
  });
}

export const hasActiveBuild = (pages: readonly { items: readonly Build[] }[] | undefined) =>
  pages?.some((page) => page.items.some((b) => isActiveBuild(b.status))) ?? false;

export function BuildList({ appId }: { appId: string }) {
  const builds = useBuilds(appId);

  if (builds.isPending) {
    return <Loading label="Loading builds…" />;
  }
  if (builds.data === undefined) {
    return (
      <ErrorMessage onRetry={() => void builds.refetch()} retrying={builds.isFetching}>
        Could not load the builds.
      </ErrorMessage>
    );
  }
  const items = builds.data.pages.flatMap((page) => page.items);
  if (items.length === 0) {
    return (
      <p className="text-sm text-slate-600">
        No builds yet. Push to the app&apos;s branch to start one.
      </p>
    );
  }
  return (
    <div>
      <ul className="divide-y divide-slate-200">
        {items.map((build) => (
          <li key={build.id} className="flex items-center justify-between gap-3 py-2">
            <div className="min-w-0">
              <Link
                to={`/builds/${build.id}`}
                className="block truncate text-sm font-medium text-slate-900 hover:underline"
              >
                {commitTitle(build)}
              </Link>
              <p className="text-xs text-slate-500">
                <code>{shortSha(build.commitSha)}</code> · {build.trigger} ·{" "}
                {new Date(build.queuedAt).toLocaleString()}
              </p>
            </div>
            <BuildStatusBadge build={build} />
          </li>
        ))}
      </ul>
      {builds.hasNextPage && (
        <button
          type="button"
          onClick={() => void builds.fetchNextPage()}
          disabled={builds.isFetchingNextPage}
          className="mt-3 text-sm text-slate-700 underline disabled:opacity-50"
        >
          {builds.isFetchingNextPage ? "Loading…" : "Older builds"}
        </button>
      )}
    </div>
  );
}
