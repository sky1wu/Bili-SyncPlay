import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  isServerMessage,
  PROTOCOL_VERSION,
  type PlaybackState,
} from "@bili-syncplay/protocol";
import { Redis } from "ioredis";
import {
  getDefaultPersistenceConfig,
  getDefaultSecurityConfig,
} from "../src/app.js";
import { createMirroredRuntimeStore } from "../src/mirrored-runtime-store.js";
import { createSessionRateLimitState } from "../src/rate-limit.js";
import {
  createRedisRoomStore,
  RedisRoomStoreCommandTimeoutError,
  type RedisRoomStoreClient,
} from "../src/redis-room-store.js";
import { createRedisRuntimeStore } from "../src/redis-runtime-store.js";
import { createRoomService } from "../src/room-service.js";
import { createInMemoryRoomStore } from "../src/room-store.js";
import { createInMemoryRuntimeStore } from "../src/runtime-store.js";
import type { Session } from "../src/types.js";
import {
  cleanupRedisNamespace,
  closeClient,
  connectClient,
  createMessageCollector,
  createMultiNodeTestKit,
} from "./multi-node-test-kit.js";

const redisUrl = process.env.REDIS_URL;
const video = {
  videoId: "BV1xx411c7mD",
  url: "https://www.bilibili.com/video/BV1xx411c7mD",
  title: "Shared",
};
const playback: PlaybackState = {
  url: video.url,
  currentTime: 9,
  playState: "playing",
  playbackRate: 1,
  updatedAt: 1,
  serverTime: 0,
  actorId: "owner",
  seq: 1,
};

test("a rejoin on node B disallows the old writer on A without consuming B's share claim", async (t) => {
  if (!redisUrl) return t.skip("REDIS_URL is not configured.");
  const kit = await createMultiNodeTestKit(redisUrl);
  t.after(() => kit.closeAll());
  const nodeA = await kit.startRoomNode("node-a");
  const nodeB = await kit.startRoomNode("node-b");
  const first = await connectClient(nodeA.wsUrl);
  const second = await connectClient(nodeB.wsUrl);
  const a = createMessageCollector(first);
  const b = createMessageCollector(second);
  try {
    const hello = { displayName: "Alice", protocolVersion: PROTOCOL_VERSION };
    first.send(JSON.stringify({ type: "room:create", payload: hello }));
    const created = await a.next("room:created");
    assert.ok(isServerMessage(created) && created.type === "room:created");
    const { roomCode, memberId, joinToken, memberToken } = created.payload;
    await a.next("room:state");
    first.send(
      JSON.stringify({
        type: "video:share",
        payload: { memberToken, video, playback },
      }),
    );
    await a.next("room:state");
    second.send(
      JSON.stringify({
        type: "room:join",
        payload: { ...hello, roomCode, joinToken, memberToken },
      }),
    );
    const joined = await b.next("room:joined");
    assert.ok(isServerMessage(joined) && joined.type === "room:joined");
    assert.equal(joined.payload.memberId, memberId);
    assert.equal(joined.payload.memberToken, memberToken);
    await b.next("room:state");
    const share = {
      type: "video:share",
      payload: {
        memberToken,
        video: { ...video, title: "New" },
        shareRequestId: 5,
      },
    };
    for (const message of [
      {
        type: "playback:update",
        payload: {
          memberToken,
          playback: {
            ...playback,
            seq: 2,
            currentTime: 30,
            syncIntent: "explicit-seek",
          },
        },
      },
      {
        type: "profile:update",
        payload: { memberToken, displayName: "Stale" },
      },
      share,
    ]) {
      first.send(JSON.stringify(message));
      const reply = await a.next("error");
      assert.ok(isServerMessage(reply) && reply.type === "error");
      assert.equal(reply.payload.code, "member_token_invalid");
      if (message === share) assert.equal(reply.payload.shareRequestId, 5);
    }
    second.send(JSON.stringify(share));
    const receipt = await b.next("video:share-result");
    assert.deepEqual(receipt.payload, { shareRequestId: 5, accepted: true });
  } finally {
    await closeClient(first);
    await closeClient(second);
  }
});

function createSession(id: string): Session {
  return {
    id,
    connectionState: "detached",
    socket: null,
    remoteAddress: null,
    origin: null,
    roomCode: null,
    memberId: null,
    memberToken: null,
    displayName: "Alice",
    joinedAt: null,
    invalidMessageCount: 0,
    rateLimitState: createSessionRateLimitState(getDefaultSecurityConfig(), 0),
  };
}

async function fixture(
  t: TestContext,
  url: string,
  mode: "both" | "local-runtime" | "local-room" = "both",
  commandTimeoutMs?: number,
) {
  const namespace = "bsp:test:" + randomUUID() + ":";
  const keyPrefix = namespace + "custom-runtime:";
  const client: RedisRoomStoreClient = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });
  const backing =
    mode === "local-room"
      ? null
      : await createRedisRoomStore(url, {
          namespace,
          redisClient: client,
          commandTimeoutMs,
        });
  const rooms = backing ?? createInMemoryRoomStore();
  const local = createInMemoryRuntimeStore();
  const shared =
    mode === "local-runtime"
      ? null
      : await createRedisRuntimeStore(url, { keyPrefix });
  const runtime = shared ? createMirroredRuntimeStore(local, shared) : local;
  const service = createRoomService({
    config: getDefaultSecurityConfig(),
    persistence: {
      ...getDefaultPersistenceConfig(),
      provider: mode === "local-room" ? "memory" : "redis",
      runtimeStoreProvider: shared ? "redis" : "memory",
      redisUrl: url,
      redisNamespace: namespace,
    },
    runtimeStore: runtime,
    roomStore: rooms,
    generateToken: randomUUID,
    logEvent: () => {},
    createRoomCode: () => "MEMBER",
  });
  t.after(async () => {
    await service.close();
    await shared?.close();
    await backing?.close();
    await cleanupRedisNamespace(url, namespace);
  });
  const owner = createSession("owner");
  const { room, memberToken } = await service.createRoomForSession(
    owner,
    "Alice",
  );
  // The first write is issued before an explicit flush of addMember.
  await service.shareVideoForSession(owner, memberToken, video, playback);
  const initial = await rooms.getRoom(room.code);
  assert.ok(initial?.sharedVideo);
  await runtime.registerSession(owner);
  await runtime.markSessionJoinedRoom(owner.id, room.code);
  const replacement = createSession("replacement");
  const replace = async () => {
    const source = shared ?? runtime;
    source.addMember(room.code, owner.id, replacement, memberToken);
    await source.flush?.();
  };
  const submit = () =>
    service.updatePlaybackForSession(owner, memberToken, {
      ...playback,
      seq: 2,
      currentTime: 30,
      syncIntent: "explicit-seek",
    });
  return {
    rooms,
    client,
    keyPrefix,
    owner,
    initial,
    runtime,
    shared,
    service,
    memberToken,
    replace,
    submit,
  };
}

for (const operation of [
  "playback:update",
  "video:share",
  "profile:update",
] as const) {
  test(`Redis ${operation} checks the shared binding inside the room CAS`, async (t) => {
    if (!redisUrl) return t.skip("REDIS_URL is not configured.");
    const {
      rooms,
      client,
      owner,
      initial,
      service,
      shared,
      memberToken,
      replace,
      submit,
    } = await fixture(t, redisUrl);
    // Hold the dispatched script. Rebinding changes neither the room bytes
    // compared by CAS nor the old node's local mirror.
    const run = client.eval.bind(client);
    let commits = 0;
    client.eval = async (...args) => {
      if (++commits === 1) await replace();
      return run(...args);
    };
    await assert.rejects(
      operation === "playback:update"
        ? submit()
        : operation === "video:share"
          ? service.shareVideoForSession(owner, memberToken, {
              ...video,
              title: "Stale",
            })
          : service.updateProfileForSession(owner, memberToken, "Stale"),
      { code: "member_token_invalid" },
    );
    assert.equal(commits, 1);
    assert.deepEqual(await rooms.getRoom(initial.code), initial);
    assert.ok(shared);
    assert.equal(owner.displayName, "Alice");
    const sessions = await shared.listClusterSessionsByRoom(initial.code);
    assert.equal(sessions.find((s) => s.id === owner.id)?.displayName, "Alice");
  });
}

test("a local runtime rechecks the seat after the Redis room read", async (t) => {
  if (!redisUrl) return t.skip("REDIS_URL is not configured.");
  const { rooms, client, initial, replace, submit } = await fixture(
    t,
    redisUrl,
    "local-runtime",
  );
  const read = client.get.bind(client);
  let reads = 0;
  client.get = async (key) => {
    const room = await read(key);
    if (++reads === 2) await replace();
    return room;
  };
  await assert.rejects(submit(), { code: "member_token_invalid" });
  assert.deepEqual(await rooms.getRoom(initial.code), initial);
});

test("a shared runtime checks membership before a local-room write", async (t) => {
  if (!redisUrl) return t.skip("REDIS_URL is not configured.");
  const { rooms, initial, replace, submit } = await fixture(
    t,
    redisUrl,
    "local-room",
  );
  await replace();
  await assert.rejects(submit(), { code: "member_token_invalid" });
  assert.deepEqual(await rooms.getRoom(initial.code), initial);
});

test("a stale non-owner cannot rename a member through the session store", async (t) => {
  if (!redisUrl) return t.skip("REDIS_URL is not configured.");
  const { runtime, shared, initial, service } = await fixture(t, redisUrl);
  assert.ok(shared);
  const guest = createSession("guest");
  const { memberToken } = await service.joinRoomForSession(
    guest,
    initial.code,
    initial.joinToken,
    "Bob",
  );
  await runtime.registerSession(guest);
  await runtime.markSessionJoinedRoom(guest.id, initial.code);
  await service.updateProfileForSession(guest, memberToken, "Robert");
  assert.equal(guest.displayName, "Robert");
  shared.addMember(
    initial.code,
    guest.id,
    createSession("replacement"),
    memberToken,
  );
  await shared.flush?.();
  await assert.rejects(
    service.updateProfileForSession(guest, memberToken, "Stale"),
    { code: "member_token_invalid" },
  );
  assert.equal(guest.displayName, "Robert");
  const stored = (await shared.listClusterSessionsByRoom(initial.code)).find(
    (s) => s.id === guest.id,
  );
  assert.equal(stored?.displayName, "Robert");
});

test("a local room's synchronous commit checks the seat after dispatch", async () => {
  const rooms = createInMemoryRoomStore();
  const runtime = createInMemoryRuntimeStore();
  const service = createRoomService({
    config: getDefaultSecurityConfig(),
    persistence: getDefaultPersistenceConfig(),
    runtimeStore: runtime,
    roomStore: rooms,
    generateToken: randomUUID,
    logEvent: () => {},
  });
  const owner = createSession("owner");
  const { room, memberToken } = await service.createRoomForSession(
    owner,
    "Alice",
  );
  const update = rooms.updateRoom;
  rooms.updateRoom = (...args) => {
    runtime.addMember(
      room.code,
      owner.id,
      createSession("new-socket"),
      memberToken,
    );
    return update(...args);
  };
  await assert.rejects(
    service.shareVideoForSession(owner, memberToken, video, playback),
    { code: "member_token_invalid" },
  );
  assert.deepEqual(await rooms.getRoom(room.code), room);
  await service.close();
});

test(
  "a timed-out Redis CAS cannot land after a kick revokes just the token",
  { timeout: 5000 },
  async (t) => {
    if (!redisUrl) return t.skip("REDIS_URL is not configured.");
    const { rooms, client, owner, initial, memberToken, shared, submit } =
      await fixture(t, redisUrl, "both", 150);
    assert.ok(shared);
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const run = client.eval.bind(client);
    let effect: Promise<unknown> | undefined;
    client.eval = (...args) => {
      effect = held.then(() => run(...args));
      return effect;
    };
    try {
      await assert.rejects(
        submit(),
        (e: unknown) =>
          e instanceof RedisRoomStoreCommandTimeoutError &&
          e.operationName === "update_room_cas",
      );
      assert.ok(effect);
      await shared.evictMemberToken(
        initial.code,
        owner.id,
        memberToken,
        Date.now() + 60_000,
      );
    } finally {
      resume();
    }
    assert.equal(await effect, "member_changed");
    assert.deepEqual(await rooms.getRoom(initial.code), initial);
  },
);

test("an unreadable binding is a storage failure and releases the sequence for retry", async (t) => {
  if (!redisUrl) return t.skip("REDIS_URL is not configured.");
  const {
    rooms,
    client,
    owner,
    initial,
    memberToken,
    shared,
    submit,
    keyPrefix,
  } = await fixture(t, redisUrl);
  assert.ok(shared);
  const tokenKey = keyPrefix + "room:" + initial.code + ":member-tokens";
  const run = client.eval.bind(client);
  client.eval = async (...args) => {
    client.eval = run;
    await run("return redis.call('SET',KEYS[1],'wrong type')", 1, tokenKey);
    return run(...args);
  };
  await assert.rejects(submit(), /WRONGTYPE/);
  assert.deepEqual(await rooms.getRoom(initial.code), initial);
  await run(
    "redis.call('DEL',KEYS[1]); return redis.call('HSET',KEYS[1],ARGV[1],ARGV[2])",
    1,
    tokenKey,
    owner.id,
    memberToken,
  );
  assert.equal((await submit()).ignored, false);
});

test("only a room store on the runtime's Redis database can use its member keys", async (t) => {
  if (!redisUrl) return t.skip("REDIS_URL is not configured.");
  const { runtime, keyPrefix, initial } = await fixture(t, redisUrl);
  assert.ok(runtime.redisMemberKeys);
  assert.deepEqual(runtime.redisMemberKeys(redisUrl, initial.code), [
    keyPrefix + "room:" + initial.code + ":members",
    keyPrefix + "room:" + initial.code + ":member-tokens",
  ]);
  assert.equal(
    runtime.redisMemberKeys("different database", initial.code),
    null,
  );
});

for (const mode of [
  "disconnect",
  "leave",
  "create",
  "rejected join",
  "local reconnect",
] as const) {
  test(`an observer sees no departure when the replaced socket ends by ${mode}`, async (t) => {
    if (!redisUrl) return t.skip("REDIS_URL is not configured.");
    const kit = await createMultiNodeTestKit(redisUrl);
    t.after(() => kit.closeAll());
    const a = await kit.startRoomNode("node-a");
    const b = await kit.startRoomNode("node-b");
    const first = await connectClient(a.wsUrl);
    const current = await connectClient(
      mode === "local reconnect" ? a.wsUrl : b.wsUrl,
    );
    const observer = await connectClient(b.wsUrl);
    const old = createMessageCollector(first);
    const fresh = createMessageCollector(current);
    const third = createMessageCollector(observer);
    const hello = { displayName: "Alice", protocolVersion: PROTOCOL_VERSION };
    try {
      first.send(JSON.stringify({ type: "room:create", payload: hello }));
      const created = await old.next("room:created");
      assert.ok(isServerMessage(created) && created.type === "room:created");
      const { roomCode, memberId, joinToken, memberToken } = created.payload;
      await old.next("room:state");
      const invite = { ...hello, roomCode, joinToken };
      observer.send(
        JSON.stringify({
          type: "room:join",
          payload: { ...invite, displayName: "Observer" },
        }),
      );
      await third.next("room:joined");
      await third.next("room:state");
      current.send(
        JSON.stringify({
          type: "room:join",
          payload: { ...invite, memberToken, displayName: "Reconnected" },
        }),
      );
      const joined = await fresh.next("room:joined");
      assert.ok(isServerMessage(joined) && joined.type === "room:joined");
      assert.equal(joined.payload.memberId, memberId);
      await fresh.next("room:state");
      await third.next("room:member-joined");
      switch (mode) {
        case "disconnect":
        case "local reconnect":
          await closeClient(first);
          break;
        case "leave":
          first.send(
            JSON.stringify({ type: "room:leave", payload: { memberToken } }),
          );
          break;
        case "create":
          first.send(JSON.stringify({ type: "room:create", payload: hello }));
          await old.next("room:created");
          break;
        case "rejected join":
          first.send(
            JSON.stringify({
              type: "room:join",
              payload: { ...invite, joinToken: randomUUID() },
            }),
          );
          await old.next("error");
          break;
      }
      assert.equal(await third.maybeNext("room:member-left", 150), null);
      // The replacement's own real departure must still remove exactly this seat.
      current.send(
        JSON.stringify({ type: "room:leave", payload: { memberToken } }),
      );
      const left = await third.next("room:member-left");
      assert.deepEqual(left.payload, {
        roomCode,
        member: { id: memberId, name: "Reconnected" },
      });
    } finally {
      await closeClient(first);
      await closeClient(current);
      await closeClient(observer);
    }
  });
}
