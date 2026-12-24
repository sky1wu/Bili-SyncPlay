import { Redis } from "ioredis";
import { startEphemeralRedis } from "../../../bench/lib/redis-harness.js";
import { command } from "../../../bench/spike/runtime.mjs";
import type { Run } from "./run.js";

const namespace = "bsp:e2e:";

async function scan(redis: Redis, prefix: string, remove: boolean) {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(
      cursor,
      "MATCH",
      prefix + "*",
      "COUNT",
      100,
    );
    if (keys.length) {
      if (!remove || keys.some((k) => !k.startsWith(prefix)))
        throw Error("Redis namespace cleanup failed");
      await redis.unlink(...keys);
    }
    cursor = next;
  } while (cursor !== "0");
}

async function connectRedis(url: string) {
  if (!url || !/^rediss?:\/\//.test(url)) throw Error("Expected Redis URL");
  const redis = new Redis(url, {
    lazyConnect: true,
    connectTimeout: 2000,
    commandTimeout: 3000,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  redis.on("error", () => {}); // report the operation without exposing connection credentials
  try {
    await redis.connect();
    if ((await redis.ping()) !== "PONG") throw Error();
  } catch {
    redis.disconnect();
    throw Error("Redis health check failed");
  }
  return redis;
}

// The hosted job owns the whole service. Never delete leftover evidence here.
export async function checkIsolatedRedis(url: string) {
  const redis = await connectRedis(url);
  try {
    await scan(redis, namespace, false);
  } finally {
    redis.disconnect();
  }
}

export async function redisRuntime(run: Run, url = "") {
  const prefix = namespace + run.id + ":";
  const external = Boolean(url.trim());
  if (!external) {
    for (const file of ["redis-server", "redis-cli"]) {
      let version;
      try {
        version = command(file, ["--version"]);
      } catch {
        throw Error("Install redis-server and redis-tools 7.x");
      }
      if (!/\b7\.\d+\./.test(version)) throw Error(file + " 7.x required");
    }
    const local = await startEphemeralRedis();
    run.defer(local.cleanup);
    url = local.redisUrl;
    if (command("redis-cli", ["-u", url, "PING"]) !== "PONG")
      throw Error("Redis CLI health check failed");
  }
  const redis = await connectRedis(url);
  run.defer(() => {
    redis.disconnect();
  });
  run.defer(async () => {
    await scan(redis, prefix, true);
    await scan(redis, prefix, false);
  });
  const key = prefix + "probe";
  await redis.set(key, "ready", "EX", 120);
  if ((await redis.get(key)) !== "ready") throw Error("Redis probe failed");
  return { prefix, url, mode: external ? "external" : "managed" };
}
