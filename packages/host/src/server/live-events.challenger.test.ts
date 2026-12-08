import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db, PostgresListenClient } from "@owneverything/core";
import { LiveEventsBroker, type InvalidationHint } from "./live-events.ts";

test("LiveEventsBroker re-establishes LISTEN when 0->1->0->1 happens across idleUnlistenMs while initial connect is still pending", async () => {
  let activeClients = 0;
  const resolvers: Array<() => void> = [];
  const notifyCallbacks: Array<(payload: string) => void> = [];

  const broker = new LiveEventsBroker({
    connectionString: "postgres://unused:unused@localhost/unused",
    db: { execute: async () => [] } as unknown as Db,
    idleUnlistenMs: 10,
    createListenClient: (): PostgresListenClient => {
      let ended = false;
      return {
        listen: async (_channel, onNotify) => {
          activeClients += 1;
          notifyCallbacks.push(onNotify);
          await new Promise<void>((resolve) => {
            resolvers.push(resolve);
          });
          return {
            unlisten: async () => {},
          };
        },
        end: async () => {
          if (!ended) {
            ended = true;
            activeClients = Math.max(0, activeClients - 1);
          }
        },
      };
    },
  });

  try {
    // 0 -> 1: start first LISTEN connection (still pending).
    const unsub1 = broker.subscribe("org-a", () => {});

    // 1 -> 0: idle timer fires and tears down #listenClient while listen() is pending.
    unsub1();
    await new Promise((resolve) => setTimeout(resolve, 25));

    // 0 -> 1: new subscriber arrives before the in-flight listen() promise settles.
    const received: InvalidationHint[] = [];
    const unsub2 = broker.subscribe("org-a", (hint) => received.push(hint));

    // Settle pending listen() promises (and any follow-up reconnect).
    for (let i = 0; i < 3; i++) {
      while (resolvers.length > 0) {
        resolvers.shift()?.();
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    assert.equal(broker.subscriberCount, 1);
    assert.ok(
      activeClients >= 1,
      `Expected an active LISTEN client for the subscribed listener, got ${activeClients}`,
    );

    const activeNotify = notifyCallbacks.at(-1);
    activeNotify?.(
      JSON.stringify({
        originId: "remote-process",
        hints: [
          {
            organizationId: "org-a",
            module: "crm",
            entity: "deal",
            id: "deal-1",
            kind: "updated",
          },
        ],
      }),
    );
    assert.equal(received.length, 1);
    assert.equal(received[0]?.id, "deal-1");

    unsub2();
  } finally {
    while (resolvers.length > 0) {
      resolvers.shift()?.();
    }
    await broker.close();
  }
});
