import type { App } from "@liman/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ApiRequestError } from "../api/client";
import { deleteApp, fetchApp, startBuild } from "../api/endpoints";
import { APPS_QUERY_KEY, AppStatusBadge } from "../components/AppList";
import { BuildList, buildsQueryKey } from "../components/BuildList";
import { DeploymentList } from "../components/DeploymentList";
import { EnvEditor } from "../components/EnvEditor";
import { ErrorMessage, Loading } from "../components/Status";

function DeleteApp({ app }: { app: App }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation({
    mutationFn: () => deleteApp(app.id),
    onSuccess: async (updated) => {
      client.setQueryData(["app", app.id], updated);
      await client.invalidateQueries({ queryKey: APPS_QUERY_KEY });
      void navigate("/");
    },
  });
  const retry = useMutation({
    mutationFn: () => deleteApp(app.id),
    onSuccess: (updated) => {
      client.setQueryData(["app", app.id], updated);
    },
  });

  if (app.status === "deleting") {
    return (
      <div>
        <p className="text-sm text-slate-600">
          This app is being deleted. Its containers and data are removed in the background.
        </p>
        {/* DELETE is safe to repeat: it re-queues the cleanup job if it was lost or failed. */}
        <div className="mt-3 flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              retry.mutate();
            }}
            disabled={retry.isPending}
            className="rounded-md border border-slate-300 px-3 py-1 text-sm text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {retry.isPending ? "Retrying…" : "Retry cleanup"}
          </button>
          {retry.isSuccess && (
            <span role="status" className="text-sm text-emerald-700">
              Cleanup queued again
            </span>
          )}
        </div>
        {retry.isError && (
          <div className="mt-3">
            <ErrorMessage>Could not queue the cleanup. Please try again.</ErrorMessage>
          </div>
        )}
      </div>
    );
  }
  return (
    <div>
      {confirming ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm text-slate-800">
            Delete <strong>{app.subdomain}</strong>? Its deployments and variables are removed.
          </span>
          <button
            type="button"
            onClick={() => {
              remove.mutate();
            }}
            disabled={remove.isPending}
            className="rounded-md bg-red-700 px-3 py-1 text-sm font-medium text-white hover:bg-red-600 disabled:opacity-50"
          >
            {remove.isPending ? "Deleting…" : "Yes, delete"}
          </button>
          <button
            type="button"
            onClick={() => {
              setConfirming(false);
            }}
            className="text-sm text-slate-700 underline"
          >
            Keep it
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => {
            setConfirming(true);
          }}
          className="rounded-md border border-red-300 px-3 py-1 text-sm text-red-800 hover:bg-red-50"
        >
          Delete app
        </button>
      )}
      {remove.isError && (
        <div className="mt-3">
          <ErrorMessage>Could not delete the app. Please try again.</ErrorMessage>
        </div>
      )}
    </div>
  );
}

function buildErrorText(error: Error) {
  if (error instanceof ApiRequestError) {
    // 409s carry a message meant for people (deleting, suspended, branch gone).
    if (error.status === 409) return error.message;
    if (error.status === 429) return "A build was just started. Wait a few seconds.";
    if (error.status === 502) return "GitHub did not answer. Wait a few seconds and try again.";
  }
  return "Could not start the build. Please try again.";
}

/** Builds the head of the branch without a push (ROADMAP 1.7) and opens the new build. */
function BuildNow({ app }: { app: App }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const start = useMutation({
    mutationFn: () => startBuild(app.id),
    onSuccess: async (build) => {
      await client.invalidateQueries({ queryKey: buildsQueryKey(app.id) });
      void navigate(`/builds/${build.id}`);
    },
  });
  return (
    <div className="flex flex-col items-end gap-2">
      <button
        type="button"
        onClick={() => {
          start.mutate();
        }}
        disabled={start.isPending || app.status !== "active"}
        className="rounded-md bg-slate-900 px-3 py-1 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
      >
        {start.isPending ? "Starting…" : "Build now"}
      </button>
      {start.isError && <ErrorMessage>{buildErrorText(start.error)}</ErrorMessage>}
    </div>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-sm text-slate-900">{children}</dd>
    </div>
  );
}

export function AppPage() {
  const { id = "" } = useParams();
  const app = useQuery({ queryKey: ["app", id], queryFn: () => fetchApp(id) });

  if (app.isPending) {
    return <Loading />;
  }
  if (app.data === undefined) {
    const notFound =
      app.error instanceof ApiRequestError && [400, 403, 404].includes(app.error.status);
    return notFound ? (
      <div>
        <h1 className="text-xl font-semibold text-slate-900">App not found</h1>
        <Link to="/" className="mt-4 inline-block text-sm text-slate-700 underline">
          Back to your apps
        </Link>
      </div>
    ) : (
      <ErrorMessage onRetry={() => void app.refetch()} retrying={app.isFetching}>
        Could not load the app.
      </ErrorMessage>
    );
  }

  const data = app.data;
  const deleting = data.status === "deleting";
  return (
    <div className="space-y-6">
      <div>
        <Link to="/" className="text-sm text-slate-600 hover:underline">
          ← Apps
        </Link>
        <div className="mt-2 flex items-center gap-3">
          <h1 className="text-xl font-semibold text-slate-900">{data.name}</h1>
          <AppStatusBadge status={data.status} />
        </div>
        <a
          href={data.url}
          target="_blank"
          rel="noreferrer"
          className="text-sm text-slate-700 underline"
        >
          {data.url}
        </a>
      </div>

      <dl className="grid grid-cols-2 gap-4 rounded-lg border border-slate-200 bg-white p-4 sm:grid-cols-4">
        <Detail label="Repository">{data.repoFullName}</Detail>
        <Detail label="Branch">{data.branch}</Detail>
        <Detail label="Port">{data.port}</Detail>
        <Detail label="Health path">{data.healthPath}</Detail>
      </dl>

      <section
        aria-labelledby="deployments-heading"
        className="rounded-lg border border-slate-200 bg-white p-4"
      >
        <h2 id="deployments-heading" className="text-base font-medium text-slate-900">
          Deployments
        </h2>
        <div className="mt-3">
          <DeploymentList app={data} />
        </div>
      </section>

      <section
        aria-labelledby="builds-heading"
        className="rounded-lg border border-slate-200 bg-white p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="builds-heading" className="text-base font-medium text-slate-900">
              Builds
            </h2>
            <p className="text-xs text-slate-500">
              A push to <code>{data.branch}</code> builds it. Build now builds its latest commit.
            </p>
          </div>
          <BuildNow app={data} />
        </div>
        <div className="mt-3">
          <BuildList appId={data.id} />
        </div>
      </section>

      <section
        aria-labelledby="env-heading"
        className="rounded-lg border border-slate-200 bg-white p-4"
      >
        <h2 id="env-heading" className="text-base font-medium text-slate-900">
          Environment variables
        </h2>
        <div className="mt-3">
          <EnvEditor appId={data.id} disabled={deleting} />
        </div>
      </section>

      <section
        aria-labelledby="danger-heading"
        className="rounded-lg border border-red-200 bg-white p-4"
      >
        <h2 id="danger-heading" className="text-base font-medium text-red-900">
          Delete
        </h2>
        <div className="mt-3">
          <DeleteApp app={data} />
        </div>
      </section>
    </div>
  );
}
