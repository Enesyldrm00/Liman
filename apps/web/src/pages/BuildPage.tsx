import { WORKER_CANCELLABLE_BUILD_STATUSES, type Build, type BuildStatus } from "@liman/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link, useParams } from "react-router";
import { ApiRequestError } from "../api/client";
import { cancelBuild, fetchBuild } from "../api/endpoints";
import {
  BuildStatusBadge,
  buildsQueryKey,
  commitTitle,
  isActiveBuild,
  shortSha,
} from "../components/BuildList";
import { LogView } from "../components/LogView";
import { ErrorMessage, Loading } from "../components/Status";
import { useBuildLog } from "../hooks/useBuildLog";

const cancellable: ReadonlySet<BuildStatus> = new Set<BuildStatus>([
  "queued",
  ...WORKER_CANCELLABLE_BUILD_STATUSES,
]);

const buildQueryKey = (id: string) => ["build", id] as const;

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-sm text-slate-900">{children}</dd>
    </div>
  );
}

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");

function CancelBuild({ build }: { build: Build }) {
  const client = useQueryClient();
  const cancel = useMutation({
    mutationFn: () => cancelBuild(build.id),
    onSuccess: async (updated) => {
      client.setQueryData(buildQueryKey(build.id), updated);
      await client.invalidateQueries({ queryKey: buildsQueryKey(build.appId) });
    },
  });
  if (!cancellable.has(build.status)) return null;
  return (
    <div className="flex items-center gap-3">
      <button
        type="button"
        onClick={() => {
          cancel.mutate();
        }}
        disabled={cancel.isPending || cancel.isSuccess}
        className="rounded-md border border-slate-300 px-3 py-1 text-sm text-slate-700 hover:bg-slate-100 disabled:opacity-50"
      >
        {cancel.isPending || cancel.isSuccess ? "Cancelling…" : "Cancel build"}
      </button>
      {cancel.isError && (
        <ErrorMessage>
          {cancel.error instanceof ApiRequestError && cancel.error.status === 409
            ? "This build can no longer be cancelled."
            : "Could not cancel the build. Please try again."}
        </ErrorMessage>
      )}
    </div>
  );
}

export function BuildPage() {
  const { id = "" } = useParams();
  const client = useQueryClient();
  const build = useQuery({
    queryKey: buildQueryKey(id),
    queryFn: () => fetchBuild(id),
    // The stage changes while the log streams; the `end` event refreshes it at the end.
    refetchInterval: (query) =>
      query.state.data && isActiveBuild(query.state.data.status) ? 3_000 : false,
  });
  const log = useBuildLog(id, () => {
    void client.invalidateQueries({ queryKey: buildQueryKey(id) });
    if (build.data) void client.invalidateQueries({ queryKey: buildsQueryKey(build.data.appId) });
  });

  if (build.isPending) {
    return <Loading />;
  }
  if (build.data === undefined) {
    const notFound =
      build.error instanceof ApiRequestError && [400, 403, 404].includes(build.error.status);
    return notFound ? (
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Build not found</h1>
        <Link to="/" className="mt-4 inline-block text-sm text-slate-700 underline">
          Back to your apps
        </Link>
      </div>
    ) : (
      <ErrorMessage onRetry={() => void build.refetch()} retrying={build.isFetching}>
        Could not load the build.
      </ErrorMessage>
    );
  }

  const data = build.data;
  return (
    <div className="space-y-6">
      <div>
        <Link to={`/apps/${data.appId}`} className="text-sm text-slate-600 hover:underline">
          ← App
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold text-slate-900">{commitTitle(data)}</h1>
          <BuildStatusBadge build={data} />
        </div>
      </div>

      <dl className="grid grid-cols-2 gap-4 rounded-lg border border-slate-200 bg-white p-4 sm:grid-cols-4">
        <Detail label="Commit">
          <code title={data.commitSha}>{shortSha(data.commitSha)}</code>
        </Detail>
        <Detail label="Trigger">{data.trigger}</Detail>
        <Detail label="Queued">{time(data.queuedAt)}</Detail>
        <Detail label="Finished">{time(data.finishedAt)}</Detail>
      </dl>

      {data.errorMessage && (
        <pre
          role="alert"
          className="whitespace-pre-wrap rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-900"
        >
          {data.errorMessage}
        </pre>
      )}

      <CancelBuild build={data} />

      <section aria-labelledby="log-heading">
        <h2 id="log-heading" className="mb-2 text-base font-medium text-slate-900">
          Build log
        </h2>
        <LogView lines={log.lines} connection={log.connection} />
      </section>
    </div>
  );
}
