import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@bili-syncplay/protocol";
import { createInMemoryRoomEventBus } from "../src/room-event-bus.js";
import { createRoomEventConsumer } from "../src/room-event-consumer.js";
import type { AttachedSession, Session } from "../src/types.js";

function createSession(
  id: string,
  roomCode: string,
  protocolVersion = 2,
): Session {
  return {
    id,
    connectionState: "attached",
    socket: {
      readyState: 1,
      OPEN: 1,
      send() {},
      close() {},
      terminate() {},
    } as unknown as AttachedSession["socket"],
    instanceId: "instance-a",
    remoteAddress: "127.0.0.1",
    origin: "chrome-extension://allowed-extension",
    roomCode,
    memberId: id,
    displayName: id,
    memberToken: `token-${id}`,
    protocolVersion,
    joinedAt: 1_000,
    invalidMessageCount: 0,
    rateLimitState: {
      roomCreate: { windowStart: 0, count: 0 },
      roomJoin: { windowStart: 0, count: 0 },
      videoShare: { windowStart: 0, count: 0 },
      playbackUpdate: { tokens: 0, lastRefillAt: 0 },
      syncRequest: { windowStart: 0, count: 0 },
      syncPing: { tokens: 0, lastRefillAt: 0 },
    },
  };
}

test("room event consumer sends room state only to local room sessions", async () => {
  const bus = createInMemoryRoomEventBus();
  const localRoomSession = createSession("member-a", "ROOM01");
  const otherRoomSession = createSession("member-b", "ROOM02");
  const sent: Array<{
    sessionId: string;
    roomCode: string;
    memberCount: number;
  }> = [];
  const logs: Array<{
    event: string;
    roomCode: string | null;
    result: string;
  }> = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode(roomCode) {
      return {
        roomCode,
        sharedVideo: null,
        playback: null,
        members: [{ id: "member-a", name: "Alice" }],
      };
    },
    listLocalSessionsByRoom(roomCode) {
      return roomCode === "ROOM01" ? [localRoomSession] : [otherRoomSession];
    },
    send(socket, message) {
      if (message.type !== "room:state") {
        throw new Error(`unexpected message type: ${message.type}`);
      }
      const session =
        socket === localRoomSession.socket
          ? localRoomSession
          : otherRoomSession;
      sent.push({
        sessionId: session.id,
        roomCode: message.payload.roomCode,
        memberCount: message.payload.members.length,
      });
    },
    instanceId: "instance-a",
    logEvent(event, data) {
      logs.push({
        event,
        roomCode: typeof data.roomCode === "string" ? data.roomCode : null,
        result: String(data.result),
      });
    },
  });

  try {
    await bus.publish({
      type: "room_member_changed",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_100,
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(sent, [
    {
      sessionId: "member-a",
      roomCode: "ROOM01",
      memberCount: 1,
    },
  ]);
  assert.deepEqual(logs, [
    {
      event: "room_event_consumed",
      roomCode: "ROOM01",
      result: "ok",
    },
  ]);
});

test("room event consumer sends member join deltas to other local room sessions", async () => {
  const bus = createInMemoryRoomEventBus();
  const joiningSession = createSession("member-a", "ROOM01");
  const existingSession = createSession("member-b", "ROOM01");
  const sent: Array<{
    sessionId: string;
    type: string;
    memberId: string;
    displayName: string;
  }> = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode() {
      throw new Error("member delta should not reload room state");
    },
    listLocalSessionsByRoom() {
      return [joiningSession, existingSession];
    },
    send(socket, message) {
      const session =
        socket === joiningSession.socket ? joiningSession : existingSession;
      if (
        message.type === "room:member-joined" ||
        message.type === "room:member-left"
      ) {
        sent.push({
          sessionId: session.id,
          type: message.type,
          memberId: message.payload.member.id,
          displayName: message.payload.member.name,
        });
      }
    },
  });

  try {
    await bus.publish({
      type: "room_member_joined",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_100,
      memberId: "member-a",
      displayName: "Alice",
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(sent, [
    {
      sessionId: "member-b",
      type: "room:member-joined",
      memberId: "member-a",
      displayName: "Alice",
    },
  ]);
});

test("room event consumer sends full room state for legacy member event sessions", async () => {
  const bus = createInMemoryRoomEventBus();
  const joiningSession = createSession("member-a", "ROOM01", 2);
  const legacySession = createSession("member-b", "ROOM01", 1);
  const sent: Array<{
    sessionId: string;
    type: string;
    memberCount: number;
  }> = [];
  let roomStateLoads = 0;

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode(roomCode) {
      roomStateLoads += 1;
      return {
        roomCode,
        sharedVideo: null,
        playback: null,
        members: [
          { id: "member-a", name: "Alice" },
          { id: "member-b", name: "Bob" },
        ],
      };
    },
    listLocalSessionsByRoom() {
      return [joiningSession, legacySession];
    },
    send(socket, message) {
      const session =
        socket === joiningSession.socket ? joiningSession : legacySession;
      sent.push({
        sessionId: session.id,
        type: message.type,
        memberCount:
          message.type === "room:state" ? message.payload.members.length : 1,
      });
    },
  });

  try {
    await bus.publish({
      type: "room_member_joined",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_100,
      memberId: "member-a",
      displayName: "Alice",
    });
  } finally {
    await consumer.close();
  }

  assert.equal(roomStateLoads, 1);
  assert.deepEqual(sent, [
    {
      sessionId: "member-b",
      type: "room:state",
      memberCount: 2,
    },
  ]);
});

test("room event consumer re-checks legacy sessions after loading fallback room state", async () => {
  const bus = createInMemoryRoomEventBus();
  const joiningSession = createSession("member-a", "ROOM01", 2);
  const detachingLegacySession = createSession("member-b", "ROOM01", 1);
  const remainingLegacySession = createSession("member-c", "ROOM01", 1);
  const sent: Array<{
    sessionId: string;
    type: string;
    memberCount: number;
  }> = [];
  const logs: Array<{ event: string; result: string }> = [];
  let roomStateLoads = 0;

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode(roomCode) {
      roomStateLoads += 1;
      detachingLegacySession.connectionState = "detached";
      detachingLegacySession.socket = null;
      detachingLegacySession.roomCode = null;
      return {
        roomCode,
        sharedVideo: null,
        playback: null,
        members: [
          { id: "member-a", name: "Alice" },
          { id: "member-c", name: "Carol" },
        ],
      };
    },
    listLocalSessionsByRoom() {
      return [joiningSession, detachingLegacySession, remainingLegacySession];
    },
    send(socket, message) {
      assert.notEqual(socket, null, "detached socket should not be used");
      const session =
        socket === remainingLegacySession.socket
          ? remainingLegacySession
          : detachingLegacySession;
      sent.push({
        sessionId: session.id,
        type: message.type,
        memberCount:
          message.type === "room:state" ? message.payload.members.length : 1,
      });
    },
    logEvent(event, data) {
      logs.push({
        event,
        result: String(data.result),
      });
    },
  });

  try {
    await bus.publish({
      type: "room_member_joined",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_100,
      memberId: "member-a",
      displayName: "Alice",
    });
  } finally {
    await consumer.close();
  }

  assert.equal(roomStateLoads, 1);
  assert.deepEqual(sent, [
    {
      sessionId: "member-c",
      type: "room:state",
      memberCount: 2,
    },
  ]);
  assert.deepEqual(logs, [
    {
      event: "room_event_consumed",
      result: "ok",
    },
  ]);
});

test("room event consumer sends member leave deltas to remaining room sessions", async () => {
  const bus = createInMemoryRoomEventBus();
  const remainingSession = createSession("member-b", "ROOM01");
  const sent: Array<{ type: string; memberId: string }> = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode() {
      throw new Error("member delta should not reload room state");
    },
    listLocalSessionsByRoom() {
      return [remainingSession];
    },
    send(_socket, message) {
      if (message.type === "room:member-left") {
        sent.push({
          type: message.type,
          memberId: message.payload.member.id,
        });
      }
    },
  });

  try {
    await bus.publish({
      type: "room_member_left",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_100,
      memberId: "member-a",
      displayName: "Alice",
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(sent, [
    {
      type: "room:member-left",
      memberId: "member-a",
    },
  ]);
});

test("room event consumer emits an empty state for deleted rooms", async () => {
  const bus = createInMemoryRoomEventBus();
  const localRoomSession = createSession("member-a", "ROOM01");
  const sent: Array<{ roomCode: string; members: number }> = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode() {
      throw new Error("room_deleted should not reload persisted room state");
    },
    listLocalSessionsByRoom() {
      return [localRoomSession];
    },
    send(_socket, message) {
      if (message.type !== "room:state") {
        throw new Error(`unexpected message type: ${message.type}`);
      }
      sent.push({
        roomCode: message.payload.roomCode,
        members: message.payload.members.length,
      });
    },
  });

  try {
    await bus.publish({
      type: "room_deleted",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-a",
      emittedAt: 1_200,
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(sent, [{ roomCode: "ROOM01", members: 0 }]);
});

test("room event consumer skips detached sessions", async () => {
  const bus = createInMemoryRoomEventBus();
  const attachedSession = createSession("member-a", "ROOM01");
  const detachedSession: Session = {
    ...createSession("member-b", "ROOM01"),
    connectionState: "detached",
    socket: null,
  };
  const sent: string[] = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode(roomCode) {
      return {
        roomCode,
        sharedVideo: null,
        playback: null,
        members: [{ id: "member-a", name: "Alice" }],
      };
    },
    listLocalSessionsByRoom() {
      return [attachedSession, detachedSession];
    },
    send(socket) {
      if (socket === attachedSession.socket) {
        sent.push(attachedSession.id);
      }
    },
  });

  try {
    await bus.publish({
      type: "room_member_changed",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-a",
      emittedAt: 1_500,
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(sent, ["member-a"]);
});

test("room event consumer re-checks room membership after loading room state", async () => {
  const bus = createInMemoryRoomEventBus();
  const movedSession = createSession("member-a", "ROOM01");
  const remainingSession = createSession("member-b", "ROOM01");
  const sent: string[] = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode(roomCode) {
      movedSession.roomCode = "ROOM02";
      return {
        roomCode,
        sharedVideo: null,
        playback: null,
        members: [{ id: "member-b", name: "Bob" }],
      };
    },
    listLocalSessionsByRoom() {
      return [movedSession, remainingSession];
    },
    send(socket) {
      const session =
        socket === movedSession.socket ? movedSession : remainingSession;
      sent.push(session.id);
    },
  });

  try {
    await bus.publish({
      type: "room_state_updated",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-a",
      emittedAt: 1_600,
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(sent, ["member-b"]);
});

test("room event consumer logs failures without throwing to the bus", async () => {
  const bus = createInMemoryRoomEventBus();
  const logs: Array<{
    event: string;
    result: string;
    roomCode: string | null;
  }> = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode() {
      throw new Error("boom");
    },
    // A local recipient is required for the consumer to reach the room state
    // read at all; without one the read is skipped by design.
    listLocalSessionsByRoom() {
      return [createSession("member-a", "ROOM99")];
    },
    send() {},
    instanceId: "instance-a",
    logEvent(event, data) {
      logs.push({
        event,
        result: String(data.result),
        roomCode: typeof data.roomCode === "string" ? data.roomCode : null,
      });
    },
  });

  try {
    await bus.publish({
      type: "room_state_updated",
      roomCode: "ROOM99",
      sourceInstanceId: "instance-b",
      emittedAt: 2_000,
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(logs, [
    {
      event: "room_event_consume_failed",
      result: "error",
      roomCode: "ROOM99",
    },
  ]);
});

test("room event consumer skips the room state read when no local session wants it", async () => {
  const bus = createInMemoryRoomEventBus();
  let roomStateReads = 0;
  const logs: string[] = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode(roomCode) {
      roomStateReads += 1;
      return {
        roomCode,
        sharedVideo: null,
        playback: null,
        members: [],
      };
    },
    // Every node receives every room's events off the single global channel,
    // so this is the common case on any node that does not host the room.
    listLocalSessionsByRoom() {
      return [];
    },
    send() {
      throw new Error("send should not be called without recipients");
    },
    instanceId: "instance-a",
    logEvent(event) {
      logs.push(event);
    },
  });

  try {
    await bus.publish({
      type: "room_state_updated",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 3_000,
    });
  } finally {
    await consumer.close();
  }

  assert.equal(roomStateReads, 0);
  // Delivery accounting is unchanged: the event is still recorded as consumed.
  assert.deepEqual(logs, ["room_event_consumed"]);
});

test("room event consumer still reads room state when a local session is present", async () => {
  const bus = createInMemoryRoomEventBus();
  const session = createSession("member-a", "ROOM01");
  let roomStateReads = 0;
  let delivered = 0;

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode(roomCode) {
      roomStateReads += 1;
      return {
        roomCode,
        sharedVideo: null,
        playback: null,
        members: [{ id: "member-a", name: "Alice" }],
      };
    },
    listLocalSessionsByRoom() {
      return [session];
    },
    send() {
      delivered += 1;
    },
    instanceId: "instance-a",
    logEvent() {},
  });

  try {
    await bus.publish({
      type: "room_state_updated",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 3_100,
    });
  } finally {
    await consumer.close();
  }

  assert.equal(roomStateReads, 1);
  assert.equal(delivered, 1);
});

const PLAYING_SNAPSHOT = {
  url: "https://www.bilibili.com/video/BV1xx411c7mD",
  currentTime: 42,
  playState: "playing" as const,
  playbackRate: 1,
  updatedAt: 8_000,
  serverTime: 8_000,
  actorId: "member-a",
  seq: 7,
};

test("broadcast room state reports how stale its playback snapshot is", async () => {
  const bus = createInMemoryRoomEventBus();
  const session = createSession("member-a", "ROOM01");
  const ages: Array<number | undefined> = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    now: () => 10_100,
    async getRoomStateByCode(roomCode) {
      return {
        roomCode,
        sharedVideo: null,
        playback: PLAYING_SNAPSHOT,
        members: [{ id: "member-a", name: "Alice" }],
      };
    },
    listLocalSessionsByRoom() {
      return [session];
    },
    send(_socket, message) {
      if (message.type === "room:state") {
        ages.push(message.payload.playbackAgeMs);
      }
    },
  });

  try {
    await bus.publish({
      type: "room_state_updated",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_100,
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(ages, [2_100]);
});

test("legacy member-delta room state reports how stale its playback snapshot is", async () => {
  // The snapshot a legacy client receives here is the one the room has held
  // since well before this join — the case the age exists for.
  const bus = createInMemoryRoomEventBus();
  const legacySession = createSession("member-b", "ROOM01", 1);
  const ages: Array<number | undefined> = [];

  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    now: () => 10_100,
    async getRoomStateByCode(roomCode) {
      return {
        roomCode,
        sharedVideo: null,
        playback: PLAYING_SNAPSHOT,
        members: [
          { id: "member-a", name: "Alice" },
          { id: "member-b", name: "Bob" },
        ],
      };
    },
    listLocalSessionsByRoom() {
      return [legacySession];
    },
    send(_socket, message) {
      if (message.type === "room:state") {
        ages.push(message.payload.playbackAgeMs);
      }
    },
  });

  try {
    await bus.publish({
      type: "room_member_joined",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_100,
      memberId: "member-a",
      displayName: "Alice",
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(ages, [2_100]);
});

test("v7 playback bypasses room reads even when a legacy read fails or peers leave", async () => {
  const bus = createInMemoryRoomEventBus();
  const modern = createSession("member-a", "ROOM01", 7);
  const older = Array.from({ length: 6 }, (_, i) =>
    createSession("legacy-" + i, "ROOM01", i + 1),
  );
  const sent: ServerMessage[] = [];
  let sessions = [modern];
  let reads = 0;
  let fail = false;
  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    now: () => 8200,
    listLocalSessionsByRoom: () => sessions,
    async getRoomStateByCode(roomCode) {
      reads++;
      if (fail) throw new Error("offline");
      older[0].roomCode = null;
      return {
        roomCode,
        roomVersion: 9,
        sharedVideo: null,
        members: [],
        playback: PLAYING_SNAPSHOT,
      };
    },
    send(_socket, message) {
      sent.push(message);
    },
  });
  const snapshot = {
    deliveryId: "a".repeat(64),
    roomVersion: 9,
    playback: PLAYING_SNAPSHOT,
  };
  const event = {
    type: "room_state_updated" as const,
    roomCode: "ROOM01",
    emittedAt: 8100,
    sourceInstanceId: "b",
    snapshot,
  };
  modern.deliveryId = snapshot.deliveryId;
  try {
    await bus.publish(event);
    assert.equal(reads, 0);
    assert.deepEqual(sent.splice(0), [
      {
        type: "room:playback-updated",
        payload: {
          roomCode: "ROOM01",
          roomVersion: 9,
          playback: PLAYING_SNAPSHOT,
          playbackAgeMs: 200,
          relayElapsedMs: 0,
        },
      },
    ]);
    sessions = [...older, modern];
    await bus.publish(event);
    assert.equal(reads, 1);
    assert.deepEqual(
      sent.map((m) => m.type),
      ["room:playback-updated", ...Array(5).fill("room:state")],
    );
    for (const m of sent.slice(1)) assert.ok(!("roomVersion" in m.payload));
    sent.length = 0;
    fail = true;
    await bus.publish(event);
    assert.deepEqual(
      sent.splice(0).map((m) => m.type),
      ["room:playback-updated"],
    );
    sessions = [modern];
    modern.deliveryId = "b".repeat(64);
    await bus.publish(event);
    assert.equal(sent.length, 0);
  } finally {
    await consumer.close();
  }
});

test("room event consumer logs successful bus events at debug level", async () => {
  const bus = createInMemoryRoomEventBus();
  const localSession = createSession("member-a", "ROOM01");
  const logs: Array<{ event: string; level: string | undefined }> = [];
  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode(roomCode) {
      return {
        roomCode,
        sharedVideo: null,
        playback: null,
        members: [{ id: "member-a", name: "Alice" }],
      };
    },
    listLocalSessionsByRoom() {
      return [localSession];
    },
    send() {},
    instanceId: "instance-a",
    logEvent(event, _data, options) {
      logs.push({ event, level: options?.level });
    },
  });

  try {
    await bus.publish({
      type: "room_member_joined",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_100,
      memberId: "member-b",
      displayName: "Bob",
    });
    await bus.publish({
      type: "room_state_updated",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_200,
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(logs, [
    { event: "room_event_consumed", level: "debug" },
    { event: "room_event_consumed", level: "debug" },
  ]);
});

test("room event consumer leaves failure log level inferred", async () => {
  const bus = createInMemoryRoomEventBus();
  const localSession = createSession("member-a", "ROOM01");
  const logs: Array<{ event: string; level: string | undefined }> = [];
  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    async getRoomStateByCode() {
      throw new Error("room store unavailable");
    },
    listLocalSessionsByRoom() {
      return [localSession];
    },
    send() {},
    logEvent(event, _data, options) {
      logs.push({ event, level: options?.level });
    },
  });

  try {
    await bus.publish({
      type: "room_state_updated",
      roomCode: "ROOM01",
      sourceInstanceId: "instance-b",
      emittedAt: 1_300,
    });
  } finally {
    await consumer.close();
  }

  assert.deepEqual(logs, [
    { event: "room_event_consume_failed", level: undefined },
  ]);
});

for (const type of ["room_state_updated", "room_member_left"] as const) {
  test(`${type} pins every full-state recipient before the shared read`, async () => {
    const bus = createInMemoryRoomEventBus();
    const recycled = createSession("recycled", "ROOM01", 1);
    const reseated = createSession("reseated", "ROOM01", 1);
    const current = createSession("current", "ROOM01", 1);
    const modern = createSession("modern", "ROOM01", 8);
    const sessions = [recycled, reseated, current, modern];
    for (const session of sessions) session.deliveryId = "original";
    const deliveries: Array<[string, string, number | undefined]> = [];
    let reads = 0;
    const consumer = await createRoomEventConsumer({
      roomEventBus: bus,
      now: () => 10_100,
      listLocalSessionsByRoom: () => sessions,
      async getRoomStateByCode(roomCode) {
        reads++;
        // Both sockets still name ROOM01. One entered a replacement room,
        // the other holds a different membership in this same room.
        recycled.deliveryId = "replacement";
        reseated.memberToken = "replacement-token";
        return {
          roomCode,
          roomVersion: 2,
          playback: PLAYING_SNAPSHOT,
          sharedVideo: null,
          members: [],
        };
      },
      send(socket, message) {
        const recipient = sessions.find((entry) => entry.socket === socket);
        assert.ok(recipient);
        deliveries.push([
          recipient.id,
          message.type,
          message.type === "room:state"
            ? message.payload.playbackAgeMs
            : undefined,
        ]);
      },
    });
    try {
      await bus.publish({
        type,
        roomCode: "ROOM01",
        sourceInstanceId: "node-a",
        emittedAt: 9_000,
        memberId: "other",
        displayName: "Other",
      });
    } finally {
      await consumer.close();
    }
    assert.equal(reads, 1);
    assert.deepEqual(deliveries.sort(), [
      ["current", "room:state", 2_100],
      [
        "modern",
        type === "room_state_updated" ? "room:state" : "room:member-left",
        type === "room_state_updated" ? 2_100 : undefined,
      ],
    ]);
  });
}

test("a failed v1 fallback never suppresses the v2-v8 leave delta", async () => {
  const bus = createInMemoryRoomEventBus();
  const sessions = Array.from({ length: 8 }, (_, i) =>
    createSession("member-" + (i + 1), "ROOM01", i + 1),
  );
  const delivered: number[] = [];
  const consumer = await createRoomEventConsumer({
    roomEventBus: bus,
    listLocalSessionsByRoom: () => sessions,
    async getRoomStateByCode() {
      throw new Error("read failed");
    },
    send(socket, message) {
      if (message.type === "room:member-left")
        delivered.push(sessions.findIndex((s) => s.socket === socket) + 1);
    },
  });
  try {
    await bus.publish({
      type: "room_member_left",
      roomCode: "ROOM01",
      memberId: "other",
      displayName: "Other",
      sourceInstanceId: "node-a",
      emittedAt: 9_000,
    });
  } finally {
    await consumer.close();
  }
  assert.deepEqual(delivered, [2, 3, 4, 5, 6, 7, 8]);
});
