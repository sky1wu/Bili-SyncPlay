import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocket, type RawData } from "ws";
import {
  createSyncServer,
  getDefaultPersistenceConfig,
  getDefaultSecurityConfig,
} from "../src/app.js";
import type { LogEventOptions } from "../src/types.js";

const ALLOWED_ORIGIN = "chrome-extension://allowed-extension";

test("publishing a room event logs at debug level", async () => {
  let resolvePublished: (entry: {
    event: string;
    level: LogEventOptions["level"];
  }) => void = () => undefined;
  const published = new Promise<{
    event: string;
    level: LogEventOptions["level"];
  }>((resolve) => {
    resolvePublished = resolve;
  });
  const server = await createSyncServer(
    {
      ...getDefaultSecurityConfig(),
      allowedOrigins: [ALLOWED_ORIGIN],
    },
    getDefaultPersistenceConfig(),
    {
      logEvent(event, _data, options) {
        if (event === "room_event_published") {
          resolvePublished({ event, level: options?.level });
        }
      },
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.httpServer.listen(0, "127.0.0.1", () => resolve());
    server.httpServer.once("error", reject);
  });
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== "string");

  const socket = new WebSocket(`ws://127.0.0.1:${address.port}`, {
    origin: ALLOWED_ORIGIN,
  });
  const created = new Promise<{ memberToken: string }>((resolve) => {
    socket.on("message", (raw: RawData) => {
      const message = JSON.parse(raw.toString()) as {
        type: string;
        payload?: { memberToken?: string };
      };
      if (message.type === "room:created" && message.payload?.memberToken) {
        resolve({ memberToken: message.payload.memberToken });
      }
    });
  });

  try {
    await once(socket, "open");
    socket.send(
      JSON.stringify({
        type: "room:create",
        payload: { displayName: "Alice" },
      }),
    );
    const { memberToken } = await created;
    socket.send(
      JSON.stringify({
        type: "profile:update",
        payload: { memberToken, displayName: "Alice Updated" },
      }),
    );
    const entry = await Promise.race([
      published,
      new Promise<never>((_resolve, reject) => {
        setTimeout(
          () => reject(new Error("room_event_published was not logged")),
          1_000,
        );
      }),
    ]);
    assert.deepEqual(entry, {
      event: "room_event_published",
      level: "debug",
    });
  } finally {
    socket.close();
    await once(socket, "close");
    await server.close();
  }
});
