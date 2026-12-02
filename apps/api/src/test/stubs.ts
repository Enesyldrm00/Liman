import type { LogHub } from "../logs/hub.js";
import type { PipelineQueue } from "../queue.js";

/** For tests that never delete apps; any call fails the test. */
export const unusedPipeline: PipelineQueue = {
  addBuilds: () => Promise.reject(new Error("pipeline queue not used in this test")),
  addDeployment: () => Promise.reject(new Error("pipeline queue not used in this test")),
  ensureCleanupApp: () => Promise.reject(new Error("pipeline queue not used in this test")),
  close: () => Promise.resolve(),
};

/** For tests that never open a live log stream; subscribing fails the request. */
export const unusedLogHub: LogHub = {
  subscribe: () => Promise.reject(new Error("log hub not used in this test")),
  close: () => Promise.resolve(),
};
