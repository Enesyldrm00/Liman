import {
  apiErrorSchema,
  appPageSchema,
  appSchema,
  buildPageSchema,
  buildSchema,
  currentUserSchema,
  deploymentPageSchema,
  deploymentSchema,
  installationListSchema,
  repoPageSchema,
  type App,
  type AppPage,
  type Build,
  type CreateAppBody,
  type CreateDeploymentBody,
  type CurrentUser,
  type Deployment,
  type Installation,
  type Repo,
} from "@liman/shared";
import type { z } from "zod";
import type { E2eConfig } from "./config.js";
import { request } from "./http.js";

// The panel's API, used the way the panel uses it: the session cookie, and the panel's
// Origin on every write (ADR-0003). Responses are checked against the shared schemas, so a
// drift between the API and its contract fails the run instead of passing silently.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

const TRANSIENT_NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"]);

/**
 * Worth another try while polling: the API restarting or briefly overloaded (5xx, 429), a
 * dropped connection, a request timeout. A 4xx such as an expired session is not.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof ApiError) return error.status >= 500 || error.status === 429;
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return (
    (code !== undefined && TRANSIENT_NETWORK_CODES.has(code)) || /timed out/.test(error.message)
  );
}

export class LimanApi {
  constructor(private readonly config: E2eConfig) {}

  private async call<T extends z.ZodType>(
    schema: T | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<z.infer<T>> {
    const headers: Record<string, string> = {
      accept: "application/json",
      cookie: this.config.sessionCookie,
    };
    if (method !== "GET") headers.origin = this.config.publicUrl;
    if (body !== undefined) headers["content-type"] = "application/json";

    const res = await request(`${this.config.apiUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.status >= 400) {
      // Only the API's own error message is shown; the request headers never are.
      const parsed = apiErrorSchema.safeParse(safeJson(res.body));
      const message = parsed.success ? parsed.data.error.message : `HTTP ${String(res.status)}`;
      throw new ApiError(res.status, `${method} ${path}: ${message}`);
    }
    if (schema === null) return undefined as z.infer<T>;
    const parsed = schema.safeParse(safeJson(res.body));
    if (!parsed.success) {
      throw new Error(`${method} ${path}: unexpected response (${parsed.error.message})`);
    }
    return parsed.data;
  }

  me(): Promise<CurrentUser> {
    return this.call(currentUserSchema, "GET", "/me");
  }

  async installations(): Promise<Installation[]> {
    return (await this.call(installationListSchema, "GET", "/github/installations")).installations;
  }

  /** Walks every page of an installation's repositories. */
  async repos(installationId: string): Promise<Repo[]> {
    const all: Repo[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
      const page = await this.call(
        repoPageSchema,
        "GET",
        `/github/installations/${installationId}/repos${query}`,
      );
      all.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return all;
  }

  listApps(cursor: string | null): Promise<AppPage> {
    const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    return this.call(appPageSchema, "GET", `/apps${query}`);
  }

  createApp(body: CreateAppBody): Promise<App> {
    return this.call(appSchema, "POST", "/apps", body);
  }

  async deleteApp(appId: string): Promise<void> {
    await this.call(null, "DELETE", `/apps/${appId}`);
  }

  /** The newest builds of an app (first page is enough: a run makes only a few). */
  async builds(appId: string): Promise<Build[]> {
    return (await this.call(buildPageSchema, "GET", `/apps/${appId}/builds`)).items;
  }

  build(buildId: string): Promise<Build> {
    return this.call(buildSchema, "GET", `/builds/${buildId}`);
  }

  /** Builds the head of the app's branch (manual build, 1.7). */
  startBuild(appId: string): Promise<Build> {
    return this.call(buildSchema, "POST", `/apps/${appId}/builds`);
  }

  async deployments(appId: string): Promise<Deployment[]> {
    return (await this.call(deploymentPageSchema, "GET", `/apps/${appId}/deployments`)).items;
  }

  createDeployment(appId: string, body: CreateDeploymentBody): Promise<Deployment> {
    return this.call(deploymentSchema, "POST", `/apps/${appId}/deployments`, body);
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
