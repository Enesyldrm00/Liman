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

  const drop = (channel: string, entry: Channel) => {
    channels.delete(channel);
    // Commands on one connection run in order: a SUBSCRIBE sent after this UNSUBSCRIBE
    // (a new client of the same build) is not undone by it.
    entry.ready
      .then(() => subscriber.unsubscribe(channel))
      .catch((error: unknown) => {
        logger.warn({ channel, errorMessage: (error as Error).message }, "unsubscribe failed");
      });
  };

  return {
    async subscribe(buildId, listener) {
      if (closed) throw new Error("log hub is closed");
      const channel = buildLogChannel(buildId);
      let entry = channels.get(channel);
      if (!entry) {
        entry = { listeners: new Set(), ready: subscriber.subscribe(channel) };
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
