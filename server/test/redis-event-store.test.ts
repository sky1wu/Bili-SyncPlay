import assert from "node:assert/strict";
import test from "node:test";
import { Redis } from "ioredis";
import { createStructuredLogger } from "../src/logger.js";
import { createRedisEventStore } from "../src/admin/redis-event-store.js";

const REDIS_URL = process.env.REDIS_URL;

function createStreamKey(): string {
  return `bsp:test:events:${Date.now()}:${Math.random().toString(16).slice(2)}`;
}

function createKeyTriplet(): {
  streamKey: string;
  countsKey: string;
  windowIndexKeyPrefix: string;
} {
  const suffix = `${Date.now()}:${Math.random().toString(16).slice(2)}`;
  return {
    streamKey: `bsp:test:events:${suffix}`,
    countsKey: `bsp:test:event_counts:${suffix}`,
    windowIndexKeyPrefix: `bsp:test:event_window_index:${suffix}`,
  };
}

test("redis event store appends, trims, and queries events across store instances", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const streamKey = createStreamKey();
  const storeA = await createRedisEventStore(REDIS_URL, {
    streamKey,
    maxLen: 2,
  });
  const storeB = await createRedisEventStore(REDIS_URL, {
    streamKey,
    maxLen: 2,
  });

  try {
    await storeA.append({
      event: "room_created",
      timestamp: "2026-03-26T11:00:00.000Z",
      data: {
        roomCode: "ROOM01",
        sessionId: "session-1",
        remoteAddress: "127.0.0.1",
        origin: "chrome-extension://allowed-extension",
        result: "ok",
      },
    });
    const joined = await storeB.append({
      event: "room_joined",
      timestamp: "2026-03-26T11:00:01.000Z",
      data: {
        roomCode: "ROOM01",
        sessionId: "session-2",
        result: "ok",
      },
    });
    await storeA.append({
      event: "room_closed",
      timestamp: "2026-03-26T11:00:02.000Z",
      data: {
        roomCode: "ROOM02",
        sessionId: "session-3",
        result: "ok",
      },
    });

    const room01 = await storeA.query({
      roomCode: "ROOM01",
      page: 1,
      pageSize: 10,
    });
    assert.equal(room01.total, 1);
    assert.equal(room01.items[0]?.id, joined.id);

    const joinedOnly = await storeB.query({
      event: "room_joined",
      page: 1,
      pageSize: 10,
    });
    assert.equal(joinedOnly.total, 1);
    assert.equal(joinedOnly.items[0]?.sessionId, "session-2");

    const trimmed = await storeA.query({
      page: 1,
      pageSize: 10,
    });
    assert.equal(trimmed.total, 2);
    assert.equal(
      trimmed.items.some((item) => item.event === "room_created"),
      false,
    );
  } finally {
    await storeA.close();
    await storeB.close();
  }
});

test("countsByEventInWindow returns accurate windowed counts even after the stream trims", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const store = await createRedisEventStore(REDIS_URL, {
    ...keys,
    maxLen: 2,
  });

  try {
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-26T13:00:30.000Z",
      data: { result: "blocked" },
    });
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-26T13:00:45.000Z",
      data: { result: "blocked" },
    });
    // These appends evict the earlier stream entries thanks to maxLen=2,
    // but the timestamp index must still remember both rate_limited
    // events from 13:00.
    await store.append({
      event: "room_joined",
      timestamp: "2026-03-26T13:05:00.000Z",
      data: { roomCode: "ROOM01", result: "ok" },
    });
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-26T13:07:00.000Z",
      data: { result: "blocked" },
    });

    const now = Date.parse("2026-03-26T13:07:30.000Z");

    const lastMinute = await store.countsByEventInWindow(
      ["rate_limited", "room_joined"],
      now - 60_000,
      now,
    );
    assert.equal(lastMinute.rate_limited, 1);
    assert.equal(lastMinute.room_joined, 0);

    const lastTenMinutes = await store.countsByEventInWindow(
      ["rate_limited", "room_joined"],
      now - 10 * 60_000,
      now,
    );
    assert.equal(lastTenMinutes.rate_limited, 3);
    assert.equal(lastTenMinutes.room_joined, 1);

    const streamSurvivors = await store.query({
      page: 1,
      pageSize: 10,
    });
    assert.ok(streamSurvivors.total <= 2);
  } finally {
    await store.close();
  }
});

test("countsByEventInWindow stays ms-accurate after boundary entries leave the stream", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const store = await createRedisEventStore(REDIS_URL, {
    ...keys,
    maxLen: 1,
  });

  try {
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-26T10:06:15.000Z",
      data: { result: "blocked" },
    });
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-26T10:06:45.000Z",
      data: { result: "blocked" },
    });
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-26T10:07:10.000Z",
      data: { result: "blocked" },
    });

    const now = Date.parse("2026-03-26T10:07:30.000Z");
    const lastMinute = await store.countsByEventInWindow(
      ["rate_limited"],
      now - 60_000,
      now,
    );
    assert.equal(lastMinute.rate_limited, 2);

    const streamSurvivors = await store.query({
      page: 1,
      pageSize: 10,
    });
    assert.equal(streamSurvivors.total, 1);
  } finally {
    await store.close();
  }
});

test("countsByEventInWindow ignores far-future timestamps when pruning the redis window index", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const store = await createRedisEventStore(REDIS_URL, {
    ...keys,
    maxLen: 1,
  });
  const now = Date.now();

  try {
    await store.append({
      event: "rate_limited",
      timestamp: new Date(now - 30_000).toISOString(),
      data: { result: "blocked" },
    });
    await store.append({
      event: "rate_limited",
      timestamp: new Date(now - 10_000).toISOString(),
      data: { result: "blocked" },
    });
    await store.append({
      event: "rate_limited",
      timestamp: new Date(now + 25 * 60 * 60_000).toISOString(),
      data: { result: "blocked" },
    });
    await store.append({
      event: "rate_limited",
      timestamp: new Date(now - 5_000).toISOString(),
      data: { result: "blocked" },
    });

    const lastMinute = await store.countsByEventInWindow(
      ["rate_limited"],
      now - 60_000,
      now + 1_000,
    );
    assert.equal(lastMinute.rate_limited, 3);

    const streamSurvivors = await store.query({
      page: 1,
      pageSize: 10,
    });
    assert.equal(streamSurvivors.total, 1);
  } finally {
    await store.close();
  }
});

test("countsByEventInWindow uses current time when pruning slightly future redis timestamps", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const store = await createRedisEventStore(REDIS_URL, {
    ...keys,
    maxLen: 1,
  });
  const now = Date.now();

  try {
    await store.append({
      event: "rate_limited",
      timestamp: new Date(now - 24 * 60 * 60_000 + 60_000).toISOString(),
      data: { result: "blocked" },
    });
    await store.append({
      event: "rate_limited",
      timestamp: new Date(now + 4 * 60_000).toISOString(),
      data: { result: "blocked" },
    });

    const lastDay = await store.countsByEventInWindow(
      ["rate_limited"],
      now - 24 * 60 * 60_000,
      now,
    );
    assert.equal(lastDay.rate_limited, 1);

    const streamSurvivors = await store.query({
      page: 1,
      pageSize: 10,
    });
    assert.equal(streamSurvivors.total, 1);
  } finally {
    await store.close();
  }
});

test("redis event store backfills the window index without replacing existing entries", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const redis = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });
  const existingTimestamp = Date.parse("2026-03-26T10:06:45.000Z");
  const indexKey = `${keys.windowIndexKeyPrefix}:rate_limited`;
  await redis.connect();

  try {
    await redis.zadd(indexKey, String(existingTimestamp), "concurrent-entry");
    await redis.xadd(
      keys.streamKey,
      "*",
      "event",
      "rate_limited",
      "timestamp",
      "2026-03-26T10:07:10.000Z",
    );

    const store = await createRedisEventStore(REDIS_URL, {
      ...keys,
      maxLen: 10,
    });
    try {
      const counts = await store.countsByEventInWindow(
        ["rate_limited"],
        Date.parse("2026-03-26T10:06:30.000Z"),
        Date.parse("2026-03-26T10:07:30.000Z"),
      );
      assert.equal(counts.rate_limited, 2);
    } finally {
      await store.close();
    }
  } finally {
    await redis.del(keys.streamKey, keys.countsKey, indexKey);
    await redis.quit();
  }
});

test("redis event store keeps merging legacy cumulative count deltas", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const legacyCountsKey = `${keys.countsKey}:legacy`;
  const migrationSnapshotKey = `${keys.countsKey}:legacy_migrated`;
  const redis = new Redis(REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });
  await redis.connect();

  try {
    await redis.hset(
      legacyCountsKey,
      "room_created",
      "123",
      "rate_limited",
      "7",
    );
    await redis.xadd(
      keys.streamKey,
      "*",
      "event",
      "room_created",
      "timestamp",
      "2026-03-26T10:07:10.000Z",
    );

    const storeA = await createRedisEventStore(REDIS_URL, {
      ...keys,
      legacyCountsKey,
      maxLen: 10,
    });
    try {
      const migratedCounts = await storeA.totalCountsByEvent([
        "room_created",
        "rate_limited",
      ]);
      assert.equal(migratedCounts.room_created, 123);
      assert.equal(migratedCounts.rate_limited, 7);

      await storeA.append({
        event: "room_created",
        timestamp: "2026-03-26T10:08:10.000Z",
        data: { roomCode: "ROOM01", result: "ok" },
      });

      await redis.hincrby(legacyCountsKey, "room_created", 2);
      await redis.hincrby(legacyCountsKey, "rate_limited", 3);

      const countsAfterLegacyWrites = await storeA.totalCountsByEvent([
        "room_created",
        "rate_limited",
      ]);
      assert.equal(countsAfterLegacyWrites.room_created, 126);
      assert.equal(countsAfterLegacyWrites.rate_limited, 10);
    } finally {
      await storeA.close();
    }

    const storeB = await createRedisEventStore(REDIS_URL, {
      ...keys,
      legacyCountsKey,
      maxLen: 10,
    });
    try {
      const countsAfterRestart = await storeB.totalCountsByEvent([
        "room_created",
        "rate_limited",
      ]);
      assert.equal(countsAfterRestart.room_created, 126);
      assert.equal(countsAfterRestart.rate_limited, 10);
    } finally {
      await storeB.close();
    }
  } finally {
    await redis.del(
      keys.streamKey,
      keys.countsKey,
      legacyCountsKey,
      migrationSnapshotKey,
      `${keys.windowIndexKeyPrefix}:room_created`,
    );
    await redis.quit();
  }
});

test("countsByEventInWindow keeps the 24h boundary timestamp alive", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const store = await createRedisEventStore(REDIS_URL, {
    ...keys,
    maxLen: 100,
  });

  try {
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-26T10:00:00.000Z",
      data: { result: "blocked" },
    });
    // Exactly 24 hours later: retention must keep the event sitting on the
    // inclusive lower boundary.
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-27T10:00:00.000Z",
      data: { result: "blocked" },
    });

    const now = Date.parse("2026-03-27T10:00:00.000Z");
    const lastDay = await store.countsByEventInWindow(
      ["rate_limited"],
      now - 24 * 60 * 60_000,
      now,
    );
    assert.equal(lastDay.rate_limited, 2);
  } finally {
    await store.close();
  }
});

test("countsByEventInWindow drops timestamps older than the retention window", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const store = await createRedisEventStore(REDIS_URL, {
    ...keys,
    maxLen: 100,
  });

  try {
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-26T10:00:00.000Z",
      data: { result: "blocked" },
    });
    // 24h+ later should trigger pruning of the 10:00 event from the
    // previous day.
    await store.append({
      event: "rate_limited",
      timestamp: "2026-03-27T10:01:00.000Z",
      data: { result: "blocked" },
    });

    const now = Date.parse("2026-03-27T10:01:30.000Z");
    const lastDay = await store.countsByEventInWindow(
      ["rate_limited"],
      now - 24 * 60 * 60_000,
      now,
    );
    assert.equal(lastDay.rate_limited, 1);
  } finally {
    await store.close();
  }
});

test("redis event store hides system events by default and can include them on demand", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const streamKey = createStreamKey();
  const store = await createRedisEventStore(REDIS_URL, {
    streamKey,
    maxLen: 10,
  });

  try {
    await store.append({
      event: "room_created",
      timestamp: "2026-03-26T12:30:00.000Z",
      data: { roomCode: "ROOM01", result: "ok" },
    });
    await store.append({
      event: "runtime_index_reaper_failed",
      timestamp: "2026-03-26T12:30:01.000Z",
      data: { result: "error" },
    });

    const defaultView = await store.query({
      page: 1,
      pageSize: 10,
    });
    assert.equal(defaultView.total, 1);
    assert.equal(defaultView.items[0]?.event, "room_created");

    const fullView = await store.query({
      includeSystem: true,
      page: 1,
      pageSize: 10,
    });
    assert.equal(fullView.total, 2);
  } finally {
    await store.close();
  }
});

test("window index allowlist skips system events and unlinks stale indexes on startup", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const keys = createKeyTriplet();
  const redis = new Redis(REDIS_URL);
  const staleKey = `${keys.windowIndexKeyPrefix}:${encodeURIComponent(
    "room_event_published",
  )}`;
  const indexedKey = `${keys.windowIndexKeyPrefix}:${encodeURIComponent(
    "room_created",
  )}`;

  try {
    // Simulate an index left behind by a version that indexed every event.
    await redis.zadd(staleKey, "1", "1-1");

    const store = await createRedisEventStore(REDIS_URL, keys);
    try {
      assert.equal(await redis.exists(staleKey), 0);

      await store.append({
        event: "room_event_published",
        timestamp: "2026-03-26T13:00:30.000Z",
        data: { roomCode: "ROOM01", result: "ok" },
      });
      await store.append({
        event: "room_created",
        timestamp: "2026-03-26T13:00:31.000Z",
        data: { roomCode: "ROOM01", result: "ok" },
      });

      const counts = await store.countsByEventInWindow(
        ["room_event_published", "room_created"],
        Date.parse("2026-03-26T13:00:00.000Z"),
        Date.parse("2026-03-26T13:01:00.000Z"),
      );
      assert.equal(counts.room_event_published, 0);
      assert.equal(counts.room_created, 1);
      assert.equal(await redis.exists(staleKey), 0);
      assert.equal(await redis.exists(indexedKey), 1);

      const totals = await store.totalCountsByEvent([
        "room_event_published",
        "room_created",
      ]);
      assert.equal(totals.room_event_published, 1);
      assert.equal(totals.room_created, 1);
    } finally {
      await store.close();
    }

    // Restart backfills the window indexes from the retained stream, which
    // still holds the room_event_published entry; it must stay unindexed.
    const reopened = await createRedisEventStore(REDIS_URL, keys);
    try {
      assert.equal(await redis.exists(staleKey), 0);
      assert.equal(await redis.exists(indexedKey), 1);
    } finally {
      await reopened.close();
    }
  } finally {
    await redis.quit();
  }
});

test("startup cleanup escapes glob metacharacters in the window index prefix", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }

  const suffix = `${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const keys = {
    streamKey: `bsp:test:events:${suffix}`,
    countsKey: `bsp:test:event_counts:${suffix}`,
    // Unescaped, "[ab]" would glob-match sibling prefixes ending in "a"/"b".
    windowIndexKeyPrefix: `bsp:test:event_window_index:${suffix}[ab]`,
  };
  const redis = new Redis(REDIS_URL);
  const ownStaleKey = `${keys.windowIndexKeyPrefix}:${encodeURIComponent(
    "room_event_published",
  )}`;
  const siblingNamespaceKey = `bsp:test:event_window_index:${suffix}a:${encodeURIComponent(
    "room_event_published",
  )}`;

  try {
    await redis.zadd(ownStaleKey, "1", "1-1");
    await redis.zadd(siblingNamespaceKey, "1", "1-1");

    const store = await createRedisEventStore(REDIS_URL, keys);
    try {
      assert.equal(await redis.exists(ownStaleKey), 0);
      assert.equal(await redis.exists(siblingNamespaceKey), 1);
    } finally {
      await store.close();
    }
  } finally {
    await redis.del(siblingNamespaceKey);
    await redis.quit();
  }
});

test("rate limit counts survive simultaneous rejections, window edges and a restart without extra rows", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }
  const keys = createKeyTriplet();
  const at = Date.now() - 2000;
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
  try {
    const writer = await createRedisEventStore(REDIS_URL, keys);
    try {
      const count = writer.countRateLimit;
      assert.ok(count);
      await writer.append({
        event: "rate_limited",
        timestamp: new Date(at).toISOString(),
        data: { sessionId: "a" },
      });
      await Promise.all([
        ...Array.from({ length: 130 }, () => count(at)),
        count(at + 1),
        writer.append({
          event: "room_joined",
          timestamp: new Date(at + 1).toISOString(),
          data: { roomCode: "other" },
        }),
        count(at + 2),
      ]);
    } finally {
      await writer.close();
    }
    const reader = await createRedisEventStore(REDIS_URL, keys);
    try {
      const fields = ["rate_limited"];
      assert.deepEqual(await reader.totalCountsByEvent(fields), {
        rate_limited: 133,
      });
      assert.deepEqual(await reader.countsByEventInWindow(fields, at, at), {
        rate_limited: 131,
      });
      assert.deepEqual(
        await reader.countsByEventInWindow(fields, at + 1, at + 2),
        { rate_limited: 2 },
      );
      const rows = await reader.query({ page: 1, pageSize: 10 });
      assert.deepEqual(
        rows.items.map((row) => row.event),
        ["room_joined", "rate_limited"],
      );
    } finally {
      await reader.close();
    }
  } finally {
    await redis.del(
      keys.streamKey,
      keys.countsKey,
      keys.windowIndexKeyPrefix + ":rate_limited",
      keys.windowIndexKeyPrefix + ":room_joined",
    );
    await redis.quit();
  }
});

test("an uninterrupted rejection burst preserves other rooms and the exact counter after drain", async (t) => {
  if (!REDIS_URL) {
    t.skip("REDIS_URL is not configured.");
    return;
  }
  const keys = createKeyTriplet();
  const refused: string[] = [];
  const store = await createRedisEventStore(REDIS_URL, {
    ...keys,
    maxLen: 12,
    onAppendsDropped: ({ reason }) => refused.push(reason),
  });
  const log = createStructuredLogger({
    eventStore: store,
    writeLine: () => {},
    diagnosisNow: () => 0,
  });
  const redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
  try {
    const start = Date.now();
    for (let i = 1; i <= 256; i++) {
      log("rate_limited", {
        sessionId: "noisy",
        roomCode: "one",
        messageType: "playback:update",
        result: "rejected",
      });
      if (i % 64 === 0) log("room_joined", { roomCode: "other", result: "ok" });
    }
    await new Promise((resolve) => setImmediate(resolve));
    const totals = await store.totalCountsByEvent([
      "room_joined",
      "rate_limited",
    ]);
    assert.deepEqual(refused, []);
    assert.deepEqual(totals, { room_joined: 4, rate_limited: 256 });
    assert.deepEqual(
      await store.countsByEventInWindow(["rate_limited"], start, Date.now()),
      { rate_limited: 256 },
    );
    const rows = await store.query({ page: 1, pageSize: 12 });
    assert.equal(rows.total, 5);
    assert.equal(rows.items.filter((r) => r.roomCode === "other").length, 4);
  } finally {
    await store.close();
    await redis.del(
      keys.streamKey,
      keys.countsKey,
      keys.windowIndexKeyPrefix + ":rate_limited",
      keys.windowIndexKeyPrefix + ":room_joined",
    );
    await redis.quit();
  }
});
