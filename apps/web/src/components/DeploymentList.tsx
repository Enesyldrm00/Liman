import type { App, CreateDeploymentBody, Deployment, DeploymentStatus } from "@liman/shared";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { ApiRequestError } from "../api/client";
import { createDeployment, fetchDeployments } from "../api/endpoints";
import { commitTitle, hasActiveBuild, shortSha, useBuilds } from "./BuildList";
import { ErrorMessage, Loading } from "./Status";

const STYLES: Record<DeploymentStatus, string> = {
  pending: "bg-indigo-100 text-indigo-900",
  active: "bg-emerald-100 text-emerald-900",
  superseded: "bg-slate-100 text-slate-700",
  failed: "bg-red-100 text-red-900",
};

const KIND_LABELS: Record<Deployment["kind"], string> = {
  build: "push",
  rollback: "rollback",
  redeploy: "redeploy",
};

export const deploymentsQueryKey = (appId: string) => ["deployments", appId] as const;

/** A rollback or redeploy the worker has not finished; the API allows one at a time. */
const isPendingRequest = (d: Deployment) => d.status === "pending" && d.kind !== "build";

/**
 * True when the env changed after the live version was deployed: the running containers
 * still have the old values, because env is given only when a container starts (ADR-0009).
 */
export function envChangedSinceDeploy(
  app: Pick<App, "envChangedAt">,
  live: Deployment | undefined,
) {
  return (
    app.envChangedAt !== null &&
    live !== undefined &&
    Date.parse(app.envChangedAt) > Date.parse(live.createdAt)
  );
}

/**
 * The rows that offer "roll back to this version": one per earlier build that was live
 * (`superseded`), on its newest row, and never the build that is live now.
 */
export function rollbackRowIds(items: readonly Deployment[], live: Deployment | undefined) {
  const builds = new Set<string>();
  const rows = new Set<string>();
  for (const d of items) {
    if (d.status !== "superseded" || d.buildId === live?.buildId || builds.has(d.buildId)) {
      continue;
    }
    builds.add(d.buildId);
    rows.add(d.id);
  }
  return rows;
}

function errorText(error: Error) {
  // 409s carry a message meant for people ("already in progress", "already live", …).
  return error instanceof ApiRequestError && error.status === 409
    ? error.message
    : "Could not start the deployment. Please try again.";
}

/**
 * The deploy history with "roll back to this version", and the redeploy notice after an env
 * change (ROADMAP 1.5). Refreshes while a deploy is under way: a rollback or redeploy that
 * is pending, or a build that is still running and will deploy when it finishes.
 */
export function DeploymentList({ app }: { app: App }) {
  const client = useQueryClient();
  const queryKey = deploymentsQueryKey(app.id);
  const builds = useBuilds(app.id);
  const buildRunning = hasActiveBuild(builds.data?.pages);
  const deployments = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => fetchDeployments(app.id, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    refetchInterval: (query) =>
      buildRunning ||
      query.state.data?.pages.some((page) => page.items.some((d) => d.status === "pending"))
        ? 3_000
        : false,
  });

  // A build can deploy and finish between two refreshes; read the history once more after it.
  const wasRunning = useRef(buildRunning);
  useEffect(() => {
    if (wasRunning.current && !buildRunning) {
      void client.invalidateQueries({ queryKey: deploymentsQueryKey(app.id) });
    }
    wasRunning.current = buildRunning;
  }, [buildRunning, client, app.id]);

  const [confirming, setConfirming] = useState<string | null>(null);
  const deploy = useMutation({
    mutationFn: (body: CreateDeploymentBody) => createDeployment(app.id, body),
    onSuccess: async () => {
      setConfirming(null);
      await client.invalidateQueries({ queryKey: deploymentsQueryKey(app.id) });
    },
  });

  if (deployments.isPending) {
    return <Loading label="Loading deployments…" />;
  }
  if (deployments.data === undefined) {
    return (
      <ErrorMessage onRetry={() => void deployments.refetch()} retrying={deployments.isFetching}>
        Could not load the deployments.
      </ErrorMessage>
    );
  }

  const items = deployments.data.pages.flatMap((page) => page.items);
  const live = items.find((d) => d.status === "active");
  const canAct = app.status === "active";
  const busy = deploy.isPending || items.some(isPendingRequest);

  const rollbackRows = canAct ? rollbackRowIds(items, live) : new Set<string>();

  return (
    <div className="space-y-3">
      {canAct && envChangedSinceDeploy(app, live) && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900"
        >
          <span>
            Environment variables changed after the live version was deployed. It still runs with
            the old values until you redeploy.
          </span>
          <button
            type="button"
            onClick={() => {
              deploy.mutate({ kind: "redeploy" });
            }}
            disabled={busy}
            className="rounded-md bg-amber-700 px-3 py-1 font-medium text-white hover:bg-amber-600 disabled:opacity-50"
          >
            Redeploy
          </button>
        </div>
      )}

      {deploy.isError && <ErrorMessage>{errorText(deploy.error)}</ErrorMessage>}

      {items.length === 0 ? (
        <p className="text-sm text-slate-600">
          Nothing deployed yet. A build that succeeds is deployed automatically.
        </p>
      ) : (
        <ul className="divide-y divide-slate-200">
          {items.map((d) => (
            <li key={d.id} className="py-2">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <Link
                    to={`/builds/${d.buildId}`}
                    className="block truncate text-sm font-medium text-slate-900 hover:underline"
                  >
                    {commitTitle(d)}
                  </Link>
                  <p className="text-xs text-slate-500">
                    <code>{shortSha(d.commitSha)}</code> · {KIND_LABELS[d.kind]} ·{" "}
                    {new Date(d.createdAt).toLocaleString()}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-3">
                  {rollbackRows.has(d.id) && confirming !== d.id && (
                    <button
                      type="button"
                      onClick={() => {
                        deploy.reset();
                        setConfirming(d.id);
                      }}
                      disabled={busy}
                      className="rounded-md border border-slate-300 px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                    >
                      Roll back to this version
                    </button>
                  )}
                  <span className={`rounded px-1.5 py-0.5 text-xs ${STYLES[d.status]}`}>
                    {d.status}
                  </span>
                </div>
              </div>
              {d.status === "failed" && d.errorMessage && (
                <p className="mt-1 text-xs text-red-800">{d.errorMessage}</p>
              )}
              {rollbackRows.has(d.id) && confirming === d.id && (
                <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
                  <span className="text-slate-800">
                    Roll back to <code>{shortSha(d.commitSha)}</code>? Traffic moves once it passes
                    its health check, with the current env.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      deploy.mutate({ kind: "rollback", buildId: d.buildId });
                    }}
                    disabled={busy}
                    className="rounded-md bg-slate-900 px-3 py-1 font-medium text-white hover:bg-slate-700 disabled:opacity-50"
                  >
                    {deploy.isPending ? "Starting…" : "Yes, roll back"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirming(null);
                    }}
                    className="text-slate-700 underline"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {deployments.hasNextPage && (
        <button
          type="button"
          onClick={() => void deployments.fetchNextPage()}
          disabled={deployments.isFetchingNextPage}
          className="text-sm text-slate-700 underline disabled:opacity-50"
        >
          {deployments.isFetchingNextPage ? "Loading…" : "Older deployments"}
        </button>
      )}
    </div>
  );
}
