import type { LineSink } from "../logs/lines.js";

// The worker starts and switches app versions only through this interface (ROADMAP
// section 5). Phase 1: Docker containers behind Traefik's file provider (DockerDeployer,
// 1.5). Phase 2: Kubernetes objects. Tests use FakeDeployer.

export interface DeploySpec {
  readonly appId: string;
  readonly buildId: string;
  /** The `pending` deployment row this deploy is for; part of the container name. */
  readonly deploymentId: string;
  /** Always a digest reference; a tag could point somewhere else by now. */
  readonly imageRef: string;
  readonly port: number;
  readonly healthPath: string;
}

export interface DeployHooks {
  /** Aborted only on worker shutdown: a deploy is never cancelled (ROADMAP section 8). */
  readonly signal: AbortSignal;
  readonly log: LineSink;
}

export interface Deployer {
  /**
   * Starts the new version and moves traffic to it once healthy. Fails with `StepError`
   * when the new version does not come up; the old one must keep serving in that case.
   * The DB transitions (`active`, `superseded`) are the pipeline's job, not the deployer's.
   */
  deploy(spec: DeploySpec, hooks: DeployHooks): Promise<void>;
}
