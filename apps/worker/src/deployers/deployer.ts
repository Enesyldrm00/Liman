import type { LineSink } from "../logs/lines.js";

// The worker starts and switches app versions only through this interface (ROADMAP
// section 5). Phase 1: Docker containers behind Traefik's file provider (DockerDeployer,
// ADR-0008). Phase 2: Kubernetes objects. Tests use FakeDeployer.

export interface DeploySpec {
  readonly appId: string;
  readonly buildId: string;
  /** The `pending` deployment row this deploy is for; part of the container name. */
  readonly deploymentId: string;
  /** Always a digest reference; a tag could point somewhere else by now. */
  readonly imageRef: string;
  /** The app is served at `<subdomain>.<base domain>`. */
  readonly subdomain: string;
  readonly port: number;
  readonly healthPath: string;
  /**
   * The app's env as it is now, decrypted (ADR-0009): given to the container at run time
   * only. `PORT` is added by the deployer.
   */
  readonly env: Readonly<Record<string, string>>;
}

export interface DeployHooks {
  /** Aborted only on worker shutdown (or a lost build): a deploy is never cancelled. */
  readonly signal: AbortSignal;
  readonly log: LineSink;
}

/** A new version that is healthy and serving traffic, before the database says so. */
export interface SwitchedDeploy {
  /** The deployment is `active` in the database: stop and remove the previous version. */
  retireOld(): Promise<void>;
  /**
   * The database could not record it (the rows changed meanwhile): send traffic back to
   * the previous version and remove the new one, so what runs matches the database.
   */
  revert(): Promise<void>;
}

/** One deployment that should be running, for {@link Deployer.reconcile}. */
export type LiveDeployment = Omit<DeploySpec, "healthPath">;

export interface ReconcileReport {
  /** Deployments whose container was missing or stopped and was started again. */
  readonly restarted: string[];
  /** Containers that belong to no live deployment and were removed. */
  readonly removed: string[];
}

export interface Deployer {
  /**
   * Starts the new version, waits until it is healthy and moves traffic to it. Fails with
   * `StepError` when it does not come up (health check, early exit); the new version is
   * removed then and the old one keeps serving untouched. The old version keeps running
   * until `retireOld`: the database is updated in between (ROADMAP section 8).
   */
  deploy(spec: DeploySpec, hooks: DeployHooks): Promise<SwitchedDeploy>;
  /** Removes everything the app has: containers and route (`cleanup-app`). */
  removeApp(appId: string): Promise<void>;
  /**
   * Startup reconcile (ROADMAP section 9): makes the running state match `live`, the
   * active deployments of the apps in `appIds` (missing → started, route rewritten) and
   * removes containers and routes of these apps that belong to nothing live. Apps not
   * listed are not touched (another worker may be deploying them).
   */
  reconcile(appIds: readonly string[], live: readonly LiveDeployment[]): Promise<ReconcileReport>;
  /** Apps that have containers or a route; the reconcile also looks at these. */
  appsWithResources(): Promise<string[]>;
}
