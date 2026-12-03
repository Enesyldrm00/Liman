import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { lastStream, stubEventSource } from "../test/eventsource";
import { apiError, stubFetch, type Routes } from "../test/fetch";
import { renderApp, testUser } from "../test/render";

const app = {
  id: "3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a",
  name: "Blog",
  subdomain: "blog",
  url: "http://blog.localhost",
  installationId: "6d1f2b0a-3e4c-4f5a-8b9c-0d1e2f3a4b5c",
  repoId: 7,
  repoFullName: "octocat/blog",
  branch: "main",
  port: 3000,
  healthPath: "/healthz",
  status: "active",
  createdAt: "2026-11-27T10:00:00.000Z",
  updatedAt: "2026-11-27T10:00:00.000Z",
  envChangedAt: null,
};
const appPath = `/api/apps/${app.id}`;
const envList = {
  vars: [
    { key: "DATABASE_URL", updatedAt: "2026-11-27T10:00:00.000Z" },
    { key: "MODE", updatedAt: "2026-11-27T10:00:00.000Z" },
  ],
};

const builds = {
  items: [
    {
      id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
      appId: app.id,
      trigger: "push",
      commitSha: "0123456789abcdef0123456789abcdef01234567",
      commitMessage: "Fix the header\n\nLonger text.",
      commitAuthor: "octocat",
      status: "failed",
      failedStage: "building",
      errorMessage: "Image build failed",
      imageRef: null,
      queuedAt: "2026-12-01T10:00:00.000Z",
      startedAt: "2026-12-01T10:00:01.000Z",
      finishedAt: "2026-12-01T10:01:00.000Z",
    },
  ],
  nextCursor: null,
};

function signedIn(routes: Routes) {
  return stubFetch({
    "GET /api/me": { body: testUser },
    [`GET ${appPath}`]: { body: app },
    [`GET ${appPath}/env`]: { body: envList },
    [`GET ${appPath}/builds`]: { body: builds },
    [`GET ${appPath}/deployments`]: { body: { items: [], nextCursor: null } },
    ...routes,
  });
}

const bodyOf = (mock: ReturnType<typeof stubFetch>, method: string) => {
  const call = mock.mock.calls.find(([, init]) => init?.method === method);
  return JSON.parse(call?.[1]?.body as string) as unknown;
};

describe("app page", () => {
  it("shows the app's details", async () => {
    signedIn({});
    renderApp(`/apps/${app.id}`);
    expect(await screen.findByRole("heading", { name: "Blog" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "http://blog.localhost" })).toHaveAttribute(
      "href",
      "http://blog.localhost",
    );
    expect(screen.getByText("octocat/blog")).toBeInTheDocument();
    expect(screen.getByText("/healthz")).toBeInTheDocument();
  });

  it("lists the app's builds with links to their logs", async () => {
    signedIn({});
    renderApp(`/apps/${app.id}`);
    const link = await screen.findByRole("link", { name: "Fix the header" });
    expect(link).toHaveAttribute("href", `/builds/${builds.items[0]?.id ?? ""}`);
    expect(screen.getByText("failed (building)")).toBeInTheDocument();
  });

  it("says when there are no builds yet", async () => {
    signedIn({ [`GET ${appPath}/builds`]: { body: { items: [], nextCursor: null } } });
    renderApp(`/apps/${app.id}`);
    expect(await screen.findByText(/No builds yet/)).toBeInTheDocument();
  });

  it("says when the app does not exist or is not the user's", async () => {
    signedIn({ [`GET ${appPath}`]: apiError(403, "forbidden") });
    renderApp(`/apps/${app.id}`);
    expect(await screen.findByRole("heading", { name: "App not found" })).toBeInTheDocument();
  });
});

describe("build now", () => {
  const started = {
    ...builds.items[0],
    id: "1b2c3d4e-5f60-4a7b-8c9d-0e1f2a3b4c5d",
    trigger: "manual",
    commitMessage: "Add login page",
    status: "queued",
    failedStage: null,
    errorMessage: null,
    startedAt: null,
    finishedAt: null,
  };

  it("starts a build of the branch and opens it", async () => {
    stubEventSource();
    const mock = signedIn({
      [`POST ${appPath}/builds`]: { status: 202, body: started },
      [`GET /api/builds/${started.id}`]: { body: started },
    });
    renderApp(`/apps/${app.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Build now" }));
    expect(await screen.findByRole("heading", { name: "Add login page" })).toBeInTheDocument();
    expect(lastStream().url).toBe(`/api/builds/${started.id}/logs/stream`);
    const posts = mock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(1);
  });

  it.each([
    [
      apiError(409, "conflict", "Installation is suspended on GitHub"),
      "Installation is suspended on GitHub",
    ],
    [
      apiError(429, "rate_limited", "Too many requests"),
      "A build was just started. Wait a few seconds.",
    ],
    [
      apiError(502, "upstream_failed", "GitHub request failed"),
      "GitHub did not answer. Wait a few seconds and try again.",
    ],
  ])("explains a refused build (%#)", async (answer, text) => {
    signedIn({ [`POST ${appPath}/builds`]: answer });
    renderApp(`/apps/${app.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Build now" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Blog" })).toBeInTheDocument();
  });

  it("cannot be used while the app is being deleted", async () => {
    signedIn({ [`GET ${appPath}`]: { body: { ...app, status: "deleting" } } });
    renderApp(`/apps/${app.id}`);
    expect(await screen.findByRole("button", { name: "Build now" })).toBeDisabled();
  });
});

describe("env editor", () => {
  it("lists keys with masked, empty values", async () => {
    signedIn({});
    renderApp(`/apps/${app.id}`);
    expect(await screen.findByDisplayValue("DATABASE_URL")).toHaveAttribute("readonly");
    const value = screen.getByLabelText("Value for DATABASE_URL");
    expect(value).toHaveValue("");
    expect(value).toHaveAttribute("type", "password");
    expect(value).toHaveAttribute("placeholder", "•••••• (unchanged)");
    // Not offered to the browser or a password manager as the panel password.
    expect(value).toHaveAttribute("autocomplete", "new-password");
    expect(value).toHaveAttribute("data-1p-ignore");
    expect(value).toHaveAttribute("data-lpignore", "true");
  });

  it("sends changed values, keeps untouched ones and drops removed keys", async () => {
    const mock = signedIn({
      [`PUT ${appPath}/env`]: {
        body: {
          vars: [
            { key: "DATABASE_URL", updatedAt: "2026-11-27T11:00:00.000Z" },
            { key: "NEW_KEY", updatedAt: "2026-11-27T11:00:00.000Z" },
          ],
        },
      },
    });
    const { client } = renderApp(`/apps/${app.id}`);
    await screen.findByDisplayValue("DATABASE_URL");

    await userEvent.click(screen.getByRole("button", { name: "Remove MODE" }));
    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(screen.getByLabelText("Key 2"), "new_key");
    await userEvent.type(screen.getByLabelText("Value for NEW_KEY"), "s3cret");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Saved");
    expect(bodyOf(mock, "PUT")).toEqual({
      vars: [{ key: "DATABASE_URL" }, { key: "NEW_KEY", value: "s3cret" }],
    });
    // The plaintext does not linger in the mutation cache either.
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((m) => m.state),
      ),
    ).not.toContain("s3cret");
    // Write-only: the value is gone from the form after saving.
    expect(screen.getByLabelText("Value for NEW_KEY")).toHaveValue("");
    expect(screen.queryByDisplayValue("s3cret")).not.toBeInTheDocument();
  });

  it("asks for a value for a new key and for a valid key, without sending", async () => {
    const mock = signedIn({});
    renderApp(`/apps/${app.id}`);
    await screen.findByDisplayValue("DATABASE_URL");
    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(screen.getByLabelText("Key 3"), "LIMAN_X");
    await userEvent.click(screen.getByRole("button", { name: "Add variable" }));
    await userEvent.type(screen.getByLabelText("Key 4"), "EMPTY");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(screen.getByText("Env key is reserved")).toBeInTheDocument();
    expect(screen.getByText("A new variable needs a value")).toBeInTheDocument();
    expect(mock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });

  it("shows the API's error", async () => {
    signedIn({ [`PUT ${appPath}/env`]: apiError(409, "conflict", "App is being deleted") });
    renderApp(`/apps/${app.id}`);
    await screen.findByDisplayValue("DATABASE_URL");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("App is being deleted");
  });

  it("cannot be edited while the app is being deleted", async () => {
    signedIn({ [`GET ${appPath}`]: { body: { ...app, status: "deleting" } } });
    renderApp(`/apps/${app.id}`);
    expect(await screen.findByDisplayValue("DATABASE_URL")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByText(/being deleted/)).toBeInTheDocument();
  });
});

describe("deleting an app", () => {
  it("asks for confirmation, sends DELETE and goes back to the list", async () => {
    const mock = signedIn({
      [`DELETE ${appPath}`]: { status: 202, body: { ...app, status: "deleting" } },
      "GET /api/github/installations": {
        body: { installations: [], installUrl: "https://github.com/apps/x/installations/new" },
      },
    });
    renderApp(`/apps/${app.id}`);
    const danger = await screen.findByRole("region", { name: "Delete" });

    await userEvent.click(within(danger).getByRole("button", { name: "Delete app" }));
    expect(mock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    await userEvent.click(within(danger).getByRole("button", { name: "Yes, delete" }));

    expect(
      await screen.findByRole("heading", { name: "Install the Liman GitHub App" }),
    ).toBeInTheDocument();
    expect(mock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true);
  });

  it("offers to retry the cleanup of an app stuck in deleting", async () => {
    const mock = signedIn({
      [`GET ${appPath}`]: { body: { ...app, status: "deleting" } },
      [`DELETE ${appPath}`]: { status: 202, body: { ...app, status: "deleting" } },
    });
    renderApp(`/apps/${app.id}`);
    const danger = await screen.findByRole("region", { name: "Delete" });
    expect(within(danger).queryByRole("button", { name: "Delete app" })).not.toBeInTheDocument();

    await userEvent.click(within(danger).getByRole("button", { name: "Retry cleanup" }));
    expect(await within(danger).findByRole("status")).toHaveTextContent("Cleanup queued again");
    expect(mock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("can be called off", async () => {
    const mock = signedIn({});
    renderApp(`/apps/${app.id}`);
    const danger = await screen.findByRole("region", { name: "Delete" });
    await userEvent.click(within(danger).getByRole("button", { name: "Delete app" }));
    await userEvent.click(within(danger).getByRole("button", { name: "Keep it" }));
    expect(within(danger).getByRole("button", { name: "Delete app" })).toBeInTheDocument();
    expect(mock.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
  });
});

describe("deployments", () => {
  const sha = (digit: string) => digit.repeat(40);
  const deployment = (
    n: number,
    status: "pending" | "active" | "superseded" | "failed",
    buildN: number,
    extra: { kind?: "build" | "rollback" | "redeploy"; errorMessage?: string } = {},
  ) => ({
    id: `00000000-0000-4000-8000-00000000000${String(n)}`,
    appId: app.id,
    buildId: `00000000-0000-4000-9000-00000000000${String(buildN)}`,
    kind: extra.kind ?? "build",
    status,
    imageRef: `registry/liman/app-${app.id}@sha256:${"a".repeat(64)}`,
    errorMessage: extra.errorMessage ?? null,
    createdAt: `2026-12-01T1${String(n)}:00:00.000Z`,
    finishedAt: null,
    commitSha: sha(String(buildN)),
    commitMessage: `Release ${String(buildN)}`,
  });
  // Newest first: build 3 failed its health check, build 2 is live, build 1 was live twice.
  const history = {
    items: [
      deployment(5, "failed", 3, { errorMessage: "Health check failed" }),
      deployment(4, "active", 2),
      deployment(3, "superseded", 1, { kind: "rollback" }),
      deployment(2, "superseded", 2),
      deployment(1, "superseded", 1),
    ],
    nextCursor: null,
  };
  const withHistory = (routes: Routes, items = history) =>
    signedIn({ [`GET ${appPath}/deployments`]: { body: items }, ...routes });
  const region = () => screen.findByRole("region", { name: "Deployments" });

  it("offers a rollback once per earlier live build, never for the live one", async () => {
    withHistory({});
    renderApp(`/apps/${app.id}`);
    const list = await region();
    expect(await within(list).findByText("Health check failed")).toBeInTheDocument();
    const rows = within(list).getAllByRole("listitem");
    expect(rows).toHaveLength(5);
    const offers = (i: number) =>
      within(rows[i] as HTMLElement).queryByRole("button", { name: "Roll back to this version" });
    // failed, active, newest row of build 1, older row of build 2 (live), older row of build 1
    expect([0, 1, 2, 3, 4].map((i) => offers(i) !== null)).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]);
  });

  it("asks for confirmation, then sends the rollback and refreshes", async () => {
    let posted = false;
    const pending = deployment(6, "pending", 1, { kind: "rollback" });
    const mock = withHistory({
      [`POST ${appPath}/deployments`]: () => {
        posted = true;
        return { status: 202, body: pending };
      },
      [`GET ${appPath}/deployments`]: () => ({
        body: posted ? { ...history, items: [pending, ...history.items] } : history,
      }),
    });
    renderApp(`/apps/${app.id}`);
    const list = await region();
    await userEvent.click(
      await within(list).findByRole("button", { name: "Roll back to this version" }),
    );
    expect(posted).toBe(false);
    expect(within(list).getByText(/Roll back to/)).toHaveTextContent("1111111");
    await userEvent.click(within(list).getByRole("button", { name: "Yes, roll back" }));

    expect(bodyOf(mock, "POST")).toEqual({
      kind: "rollback",
      buildId: "00000000-0000-4000-9000-000000000001",
    });
    // The pending rollback shows up; no second deploy can start while it runs.
    expect(await within(list).findByText("pending")).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "Roll back to this version" })).toBeDisabled();
  });

  it("can be called off", async () => {
    const mock = withHistory({});
    renderApp(`/apps/${app.id}`);
    const list = await region();
    await userEvent.click(
      await within(list).findByRole("button", { name: "Roll back to this version" }),
    );
    await userEvent.click(within(list).getByRole("button", { name: "Cancel" }));
    expect(within(list).queryByRole("button", { name: "Yes, roll back" })).not.toBeInTheDocument();
    expect(mock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("shows the API's reason when the rollback is refused", async () => {
    withHistory({
      [`POST ${appPath}/deployments`]: apiError(
        409,
        "conflict",
        "A rollback or redeploy of this app is already in progress",
      ),
    });
    renderApp(`/apps/${app.id}`);
    const list = await region();
    await userEvent.click(
      await within(list).findByRole("button", { name: "Roll back to this version" }),
    );
    await userEvent.click(within(list).getByRole("button", { name: "Yes, roll back" }));
    expect(await within(list).findByRole("alert")).toHaveTextContent("already in progress");
  });

  it("offers a redeploy when the env changed after the live version was deployed", async () => {
    // The live deployment (4) was created at 14:00.
    const mock = withHistory({
      [`GET ${appPath}`]: { body: { ...app, envChangedAt: "2026-12-01T14:30:00.000Z" } },
      [`POST ${appPath}/deployments`]: {
        status: 202,
        body: deployment(6, "pending", 2, { kind: "redeploy" }),
      },
    });
    renderApp(`/apps/${app.id}`);
    const list = await region();
    expect(await within(list).findByText(/changed after the live version/)).toBeInTheDocument();
    await userEvent.click(within(list).getByRole("button", { name: "Redeploy" }));
    expect(bodyOf(mock, "POST")).toEqual({ kind: "redeploy" });
  });

  it("does not offer a redeploy when the live version already has the env", async () => {
    withHistory({
      [`GET ${appPath}`]: { body: { ...app, envChangedAt: "2026-12-01T13:30:00.000Z" } },
    });
    renderApp(`/apps/${app.id}`);
    const list = await region();
    await within(list).findByText("Health check failed");
    expect(within(list).queryByRole("button", { name: "Redeploy" })).not.toBeInTheDocument();
  });

  it("shows the redeploy notice right after the env is saved", async () => {
    let saved = false;
    withHistory({
      [`GET ${appPath}`]: () => ({
        body: { ...app, envChangedAt: saved ? "2026-12-01T15:00:00.000Z" : null },
      }),
      [`PUT ${appPath}/env`]: () => {
        saved = true;
        return { body: envList };
      },
    });
    renderApp(`/apps/${app.id}`);
    const list = await region();
    await within(list).findByText("Health check failed");
    expect(within(list).queryByText(/changed after the live version/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await within(list).findByText(/changed after the live version/)).toBeInTheDocument();
  });

  it("offers no actions while the app is being deleted", async () => {
    withHistory({
      [`GET ${appPath}`]: {
        body: { ...app, status: "deleting", envChangedAt: "2026-12-01T15:00:00.000Z" },
      },
    });
    renderApp(`/apps/${app.id}`);
    const list = await region();
    await within(list).findByText("Health check failed");
    expect(within(list).queryAllByRole("button")).toHaveLength(0);
  });

  it("says when nothing is deployed yet", async () => {
    signedIn({});
    renderApp(`/apps/${app.id}`);
    expect(await within(await region()).findByText(/Nothing deployed yet/)).toBeInTheDocument();
  });
});
