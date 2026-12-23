// Dedicated E2E process. Only its own room-event publisher is faulted.
import { once } from "node:events";
import { mock } from "node:test";
import { Redis } from "ioredis";
import {
  createSyncServer,
  getDefaultPersistenceConfig,
  getDefaultSecurityConfig,
  type SyncServer,
} from "../../../server/src/app.js";
import {
  getRedisRoomEventChannel,
  getRedisRuntimeKeyPrefix,
} from "../../../server/src/redis-namespace.js";

export type Launch = {
  instanceId: string;
  origins: string[];
  port: number;
  store?: { prefix: string; url: string };
};
let server: SyncServer | undefined;
let armed = false;
let attempts = 0;
let primaryPurged = false;
const reply = (data: object) => process.send?.(data);
async function start({ instanceId, origins, port, store }: Launch) {
  const config = getDefaultPersistenceConfig();
  config.instanceId = instanceId;
  if (store) {
    Object.assign(config, {
      provider: "redis",
      runtimeStoreProvider: "redis",
      roomEventBusProvider: "redis",
      adminCommandBusProvider: "redis",
      redisUrl: store.url,
      redisNamespace: store.prefix,
      nodeHeartbeatEnabled: true,
      nodeHeartbeatIntervalMs: 450,
      nodeHeartbeatTtlMs: 2000,
    });
    const channel = getRedisRoomEventChannel(store.prefix);
    const publish = Redis.prototype.publish;
    mock.method(
      Redis.prototype,
      "publish",
      async function (this: Redis, key: string, message: string) {
        if (armed && key === channel) {
          const event = JSON.parse(message);
          if (
            event.type === "room_state_updated" &&
            event.sourceInstanceId === instanceId
          ) {
            const n = ++attempts;
            const seats = await this.scard(
              getRedisRuntimeKeyPrefix(store.prefix) +
                "room:" +
                event.roomCode +
                ":sessions",
            );
            reply({ attempt: n, seats, primaryPurged });
            if (n === 1) throw Error("injected first room-state refusal");
            armed = false;
          }
        }
        return Reflect.apply(publish, this, [key, message]);
      },
    );
  }
  server = await createSyncServer(
    { ...getDefaultSecurityConfig(), allowedOrigins: origins },
    config,
    {
      logEvent: (event, data) => {
        // This production event occurs after the sweep's final flush and
        // after purgeNodeStatus. Only a subsequent sweep can see it.
        if (
          event === "runtime_index_sessions_reaped" &&
          data.cleanedSessions === 1 &&
          Array.isArray(data.purgedInstanceIds) &&
          data.purgedInstanceIds.includes("primary")
        )
          primaryPurged = true;
      },
    },
  );
  server.httpServer.listen(port, "127.0.0.1");
  await once(server.httpServer, "listening");
  const address = server.httpServer.address();
  if (!address || typeof address === "string") throw Error("no listener");
  reply({ port: address.port });
}
async function command(message: Launch | "arm" | "stop") {
  if (message === "arm") {
    armed = true;
    attempts = 0;
    reply({ armed: true });
    return;
  }
  if (message === "stop") {
    const failures = await server!.close();
    if (failures.length) throw Error("shutdown failed");
    process.disconnect();
    return;
  }
  await start(message);
}
process.on("message", (message: Launch | "arm" | "stop") => {
  void command(message).catch((error: Error) => {
    console.error("E2E server", error.name);
    process.exit(1);
  });
});
process.on("disconnect", () => process.exit(0));
