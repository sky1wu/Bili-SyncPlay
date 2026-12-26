import assert from "node:assert/strict";
import { on } from "node:events";
import test from "node:test";
import { isServerMessage } from "@bili-syncplay/protocol";
import type { WebSocket } from "ws";
import {
  createSyncServer,
  getDefaultPersistenceConfig,
  getDefaultSecurityConfig,
} from "../src/app.js";
import {
  closeClient,
  connectClient,
  MULTI_NODE_ALLOWED_ORIGIN,
  waitForCondition,
} from "./multi-node-test-kit.js";

async function createRoom(socket: WebSocket): Promise<string> {
  const messages = on(socket, "message", {
    signal: AbortSignal.timeout(2_000),
    close: ["close"],
  });
  socket.send(
    JSON.stringify({
      type: "room:create",
      payload: { displayName: "Alice" },
    }),
  );
  for await (const [raw] of messages) {
    const message: unknown = JSON.parse(String(raw));
    assert.ok(isServerMessage(message));
    if (message.type === "error") assert.fail(message.payload.message);
    if (message.type === "room:created") return message.payload.memberToken;
  }
  throw new Error("WebSocket closed before room:created");
}

test("publishing a room event logs at debug level", async (t) => {
  const levels: Array<string | undefined> = [];
  const server = await createSyncServer(
    {
      ...getDefaultSecurityConfig(),
      allowedOrigins: [MULTI_NODE_ALLOWED_ORIGIN],
    },
    getDefaultPersistenceConfig(),
    {
      logEvent(event, _data, options) {
        if (event === "room_event_published") {
          levels.push(options?.level);
        }
      },
    },
  );
  t.after(async () => {
    await server.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.httpServer.listen(0, "127.0.0.1", () => resolve());
    server.httpServer.once("error", reject);
  });
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== "string");

  const socket = await connectClient(`ws://127.0.0.1:${address.port}`, {
    openTimeoutMs: 2_000,
  });
  try {
    const memberToken = await createRoom(socket);
    socket.send(
      JSON.stringify({
        type: "profile:update",
        payload: { memberToken, displayName: "Alice Updated" },
      }),
    );
    await waitForCondition(() => levels.length > 0);
    assert.deepEqual(levels, ["debug"]);
  } finally {
    await closeClient(socket);
  }
});
