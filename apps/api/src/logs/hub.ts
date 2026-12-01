import { buildLogChannel, buildLogMessageSchema, type BuildLogMessage } from "@liman/shared";
import type { Redis } from "ioredis";
import type { Logger } from "pino";

// One Redis subscriber connection per API process (ROADMAP section 11, step 8). Every SSE
// client of a build shares one channel subscription; the hub hands each message to them.
// A connection per client would run Redis out of connections with a few open tabs.

export interface LogListener {
  onMessage(message: BuildLogMessage): void;
  /** The hub is closing (API shutdown); the stream should end so the client reconnects. */
  onClose(): void;
}

export interface LogHub {
  /**
   * Resolves once Redis has confirmed the subscription, so a message published after this
   * reaches the listener. Returns the function that removes the listener.
   */
  subscribe(buildId: string, listener: LogListener): Promise<() => void>;
  /** Ends every listener and unsubscribes. */
  close(): Promise<void>;
}

/** The parts of an ioredis client in subscriber mode the hub uses. */
export type Subscriber = Pick<Redis, "subscribe" | "unsubscribe" | "on" | "quit">;

interface Channel {
  listeners: Set<LogListener>;
  /** The SUBSCRIBE in flight or done; later listeners of the channel wait for it too. */
  ready: Promise<unknown>;
  /** Redis confirmed the SUBSCRIBE. */
  subscribed: boolean;
}

/** `subscribe` after `close`: the API is shutting down. */
export class LogHubClosedError extends Error {
  constructor() {
    super("log hub is closed");
    this.name = "LogHubClosedError";
  }
}

export function createLogHub(subscriber: Subscriber, logger: Logger): LogHub {
  const channels = new Map<string, Channel>();
  let closed = false;

  subscriber.on("message", (channel: string, raw: string) => {
    const entry = channels.get(channel);
    if (!entry) return;
    let message: BuildLogMessage;
    try {
      message = buildLogMessageSchema.parse(JSON.parse(raw));
    } catch {
      logger.warn({ channel }, "ignoring a malformed build log message");
      return;
    }
    for (const listener of entry.listeners) {
      listener.onMessage(message);
    }
  });

  const unsubscribe = (channel: string) => {
    subscriber.unsubscribe(channel).catch((error: unknown) => {
      logger.warn({ channel, errorMessage: (error as Error).message }, "unsubscribe failed");
    });
  };

  const drop = (channel: string, entry: Channel) => {
    channels.delete(channel);
    if (entry.subscribed) {
      // Sent now: commands on one connection run in order, so a SUBSCRIBE of a new client
      // of the same build, sent after this, is not undone by it.
      unsubscribe(channel);
      return;
    }
    // Still in flight. If a new client of the build arrived meanwhile, its SUBSCRIBE is
    // already queued behind ours; unsubscribing afterwards would cut it off, so the
    // channel is left to the new entry.
    entry.ready
      .then(() => {
        if (!channels.has(channel)) unsubscribe(channel);
      })
      .catch(() => undefined);
  };

  return {
    async subscribe(buildId, listener) {
      if (closed) throw new LogHubClosedError();
      const channel = buildLogChannel(buildId);
      let entry = channels.get(channel);
      if (!entry) {
        const created: Channel = {
          listeners: new Set(),
          ready: subscriber.subscribe(channel),
          subscribed: false,
        };
        created.ready = created.ready.then((result) => {
          created.subscribed = true;
          return result;
        });
        entry = created;
        channels.set(channel, entry);
      }
      entry.listeners.add(listener);
      const current = entry;
      const remove = () => {
        if (!current.listeners.delete(listener)) return;
        if (current.listeners.size === 0 && channels.get(channel) === current) {
          drop(channel, current);
        }
      };
      try {
        await current.ready;
      } catch (error) {
        // Nothing to unsubscribe. The next client tries a fresh SUBSCRIBE instead of
        // reusing the failed one.
        current.listeners.delete(listener);
        if (channels.get(channel) === current) channels.delete(channel);
        throw error;
      }
      return remove;
    },

    async close() {
      closed = true;
      const all = [...channels.values()].flatMap((entry) => [...entry.listeners]);
      channels.clear();
      for (const listener of all) listener.onClose();
      await subscriber.quit().catch(() => undefined);
    },
  };
}
