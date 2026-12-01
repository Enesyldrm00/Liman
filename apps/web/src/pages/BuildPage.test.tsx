import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { isAtBottom } from "../components/LogView";
import { lastStream, logLine, stubEventSource } from "../test/eventsource";
import { apiError, stubFetch, type Routes } from "../test/fetch";
import { renderApp, testUser } from "../test/render";

const appId = "3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a";
const build = {
  id: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  appId,
  trigger: "push",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  commitMessage: "Add login page\n\nWith tests.",
  commitAuthor: "octocat",
  status: "building",
  failedStage: null,
  errorMessage: null,
  imageRef: null,
  queuedAt: "2026-12-01T10:00:00.000Z",
  startedAt: "2026-12-01T10:00:01.000Z",
  finishedAt: null,
};
const buildPath = `/api/builds/${build.id}`;

function signedIn(routes: Routes) {
  return stubFetch({
    "GET /api/me": { body: testUser },
    [`GET ${buildPath}`]: { body: build },
    ...routes,
  });
}

const calls = (mock: ReturnType<typeof stubFetch>, key: string) =>
  mock.mock.calls.filter(
    ([path, init]) => typeof path === "string" && `${init?.method ?? "GET"} ${path}` === key,
  ).length;

beforeEach(() => {
  stubEventSource();
});

describe("build page", () => {
  it("shows the build and opens its log stream", async () => {
    signedIn({});
    renderApp(`/builds/${build.id}`);
    expect(await screen.findByRole("heading", { name: "Add login page" })).toBeInTheDocument();
    expect(screen.getByText("0123456")).toBeInTheDocument();
    expect(screen.getByText("building")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "← App" })).toHaveAttribute("href", `/apps/${appId}`);
    expect(lastStream().url).toBe(`${buildPath}/logs/stream`);
    expect(screen.getByText("Connecting…")).toBeInTheDocument();
  });

  it("shows a failed build's stage and error", async () => {
    signedIn({
      [`GET ${buildPath}`]: {
        body: {
          ...build,
          status: "failed",
          failedStage: "building",
          errorMessage: "Image build failed (exit code 1)",
          finishedAt: "2026-12-01T10:01:00.000Z",
        },
      },
    });
    renderApp(`/builds/${build.id}`);
    expect(await screen.findByText("failed (building)")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Image build failed (exit code 1)");
    expect(screen.queryByRole("button", { name: "Cancel build" })).not.toBeInTheDocument();
  });

  it("streams lines with their stream styles and stops at end", async () => {
    const fetchMock = signedIn({});
    renderApp(`/builds/${build.id}`);
    await screen.findByRole("heading", { name: "Add login page" });
    const stream = lastStream();
    stream.open();
    expect(screen.getByText("Live")).toBeInTheDocument();

    stream.send(
      logLine("system", "▶ Building image", 1),
      logLine("stdout", "Step 1/4 : FROM node"),
      logLine("stderr", "npm warn deprecated"),
    );
    expect(await screen.findByText("npm warn deprecated")).toHaveAttribute("data-stream", "stderr");
    expect(screen.getByText("npm warn deprecated")).toHaveClass("text-red-400");
    expect(screen.getByText("▶ Building image")).toHaveAttribute("data-stream", "system");

    const before = calls(fetchMock, `GET ${buildPath}`);
    stream.end("succeeded");
    expect(screen.getByText("Log complete")).toBeInTheDocument();
    expect(stream.readyState).toBe(2);
    // The build is fetched again to show its final status.
    await waitFor(() => {
      expect(calls(fetchMock, `GET ${buildPath}`)).toBeGreaterThan(before);
    });
  });

  it("ignores a line it already has", async () => {
    signedIn({});
    renderApp(`/builds/${build.id}`);
    await screen.findByRole("heading", { name: "Add login page" });
    const stream = lastStream();
    stream.send(logLine("stdout", "once", 1), logLine("stdout", "two", 2));
    stream.send(logLine("stdout", "once", 1));
    await screen.findByText("two");
    expect(screen.getAllByText("once")).toHaveLength(1);
  });

  it("skips a message that is not a log line", async () => {
    signedIn({});
    renderApp(`/builds/${build.id}`);
    await screen.findByRole("heading", { name: "Add login page" });
    const stream = lastStream();
    stream.sendRaw("not json");
    stream.sendRaw(JSON.stringify({ seq: "x" }));
    stream.send(logLine("stdout", "after the bad ones", 1));
    expect(await screen.findByText("after the bad ones")).toBeInTheDocument();
  });

  it("shows when the connection drops and when it is refused", async () => {
    signedIn({});
    renderApp(`/builds/${build.id}`);
    await screen.findByRole("heading", { name: "Add login page" });
    const stream = lastStream();
    stream.open();
    stream.drop();
    expect(screen.getByText("Connecting…")).toBeInTheDocument();
    stream.open();
    expect(screen.getByText("Live")).toBeInTheDocument();
    stream.refuse();
    expect(screen.getByText("Disconnected")).toBeInTheDocument();
  });

  it("cancels a running build", async () => {
    const fetchMock = signedIn({
      [`POST ${buildPath}/cancel`]: { status: 202, body: build },
    });
    renderApp(`/builds/${build.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel build" }));
    expect(await screen.findByRole("button", { name: "Cancelling…" })).toBeDisabled();
    expect(calls(fetchMock, `POST ${buildPath}/cancel`)).toBe(1);
  });

  it("says when a build can no longer be cancelled", async () => {
    signedIn({ [`POST ${buildPath}/cancel`]: apiError(409, "conflict") });
    renderApp(`/builds/${build.id}`);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel build" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This build can no longer be cancelled.",
    );
  });

  it("says when the build does not exist or is not the user's", async () => {
    signedIn({ [`GET ${buildPath}`]: apiError(404, "not_found") });
    renderApp(`/builds/${build.id}`);
    expect(await screen.findByRole("heading", { name: "Build not found" })).toBeInTheDocument();
  });
});

describe("log view scrolling", () => {
  it("treats the last few pixels as the bottom", () => {
    expect(isAtBottom({ scrollTop: 900, scrollHeight: 1000, clientHeight: 100 })).toBe(true);
    expect(isAtBottom({ scrollTop: 880, scrollHeight: 1000, clientHeight: 100 })).toBe(true);
    expect(isAtBottom({ scrollTop: 500, scrollHeight: 1000, clientHeight: 100 })).toBe(false);
  });

  it("stops following when the reader scrolls up and resumes on request", async () => {
    signedIn({});
    renderApp(`/builds/${build.id}`);
    await screen.findByRole("heading", { name: "Add login page" });
    lastStream().send(logLine("stdout", "first", 1));
    await screen.findByText("first");

    const box = screen.getByTestId("build-log");
    Object.defineProperty(box, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(box, "clientHeight", { configurable: true, value: 100 });
    box.scrollTop = 200;
    fireEvent.scroll(box);
    const follow = await screen.findByRole("button", { name: "Follow output" });

    // New lines do not pull the reader down while they read.
    lastStream().send(logLine("stdout", "second", 2));
    await screen.findByText("second");
    expect(box.scrollTop).toBe(200);

    await userEvent.click(follow);
    expect(box.scrollTop).toBe(1000);
    expect(screen.queryByRole("button", { name: "Follow output" })).not.toBeInTheDocument();
  });
});
