import assert from "node:assert/strict";
import test from "node:test";
import {
  PROTOCOL_VERSION,
  type RoomState,
  type PlaybackState,
  type ServerMessage,
} from "@bili-syncplay/protocol";
import { RoomSession } from "../src/background/room-session";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";
import { seedSession } from "./room-session-fixture";

const roomCode = "ROOM01";
const cached: RoomState = {
  roomCode,
  members: [{ id: "old", name: "Alice" }],
  sharedVideo: {
    videoId: "BV199W9zEEcH",
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
    title: "A",
  },
  playback: null,
};
const persisted = {
  roomCode,
  joinToken: "invite",
  memberId: "old",
  memberToken: "previous",
  roomState: cached,
};
const joined = {
  type: "room:joined",
  payload: {
    roomCode,
    memberToken: "fresh",
    memberId: "new",
    serverProtocolVersion: PROTOCOL_VERSION,
  },
} satisfies ServerMessage;
const created = {
  type: "room:created",
  payload: { ...joined.payload, joinToken: "created-invite" },
} satisfies ServerMessage;

function openTransport() {
  const { connection } = createBackgroundRuntimeState();
  connection.connected = true;
  connection.socketGeneration = 1;
  connection.socket = { readyState: WebSocket.OPEN } as WebSocket;
  return connection;
}

test("the same saved credentials confer no rights until this socket rejoins and receives its own snapshot", () => {
  const session = new RoomSession();
  const transport = openTransport();
  session.restore(persisted);
  assert.equal(session.phase, "recovering");
  assert.deepEqual(session.saved(), persisted);
  assert.equal(session.view(transport).connected, false);
  assert.equal(session.access(transport).member, null);
  assert.equal(session.access(transport).canStartShare, false);
  assert.equal(session.apply(cached, "full", 1), false);

  assert.deepEqual(session.nextRequest(1, "Alice"), {
    type: "room:join",
    payload: {
      roomCode,
      joinToken: "invite",
      memberToken: "previous",
      displayName: "Alice",
      protocolVersion: PROTOCOL_VERSION,
    },
  });
  assert.equal(session.phase, "rejoining");
  assert.equal(session.nextRequest(1, "Alice"), null);
  assert.equal(session.accept(joined, 0), false);
  assert.equal(session.accept(created, 1), false);
  assert.equal(
    session.accept(
      { ...joined, payload: { ...joined.payload, roomCode: "OTHER1" } },
      1,
    ),
    false,
  );
  assert.equal(session.errorAction("room_full", false, 0), "ignore");
  assert.equal(session.errorAction("room_full", false, 1), "retry");
  assert.equal(session.accept(joined, 1), true);
  const grant = session.access(transport).member;
  assert.equal(grant?.memberToken, "fresh");
  assert.equal(session.phase, "awaiting-snapshot");
  assert.equal(session.view(transport).memberId, "new");
  assert.equal(session.apply(cached, "playback", 1), false);
  assert.equal(session.apply({ ...cached, members: [] }, "members", 1), true);
  assert.equal(session.access(transport).snapshot, null);
  assert.equal(session.access(transport).canStartShare, false);
  assert.equal(
    session.apply({ ...cached, roomCode: "OTHER1" }, "full", 1),
    false,
  );
  assert.equal(session.apply(cached, "full", 1), true);
  assert.equal(session.phase, "ready");
  assert.equal(session.access(transport).snapshot, cached);
  assert.equal(session.access(transport).member, grant);
  assert.equal(session.access(transport).canStartShare, true);
  assert.equal(session.errorAction("internal_error", false, 1), "report");
  assert.equal(session.accept(joined, 1), false);

  transport.socketGeneration++;
  assert.equal(session.access(transport).member, null);
  assert.equal(session.view(transport).roomState, null);
  assert.equal(session.nextRequest(2, null)?.type, "room:join");
  assert.equal(session.accept(joined, 1), false);
  assert.equal(session.accept(joined, 2), true);
  assert.notEqual(session.access(transport).member, grant);
  assert.equal(session.apply(cached, "full", 1), false);
  assert.equal(session.access(transport).snapshot, null);
  session.disconnected();
  assert.equal(session.phase, "recovering");
  assert.equal(session.target?.memberToken, "fresh");
  session.clear();
  assert.equal(session.phase, "idle");
  assert.equal(session.wantsConnection, false);
  assert.equal(session.target, null);
  assert.equal(session.cache, null);
  assert.equal(session.nextRequest(3, null), null);
});

test("restoration rejects a partial invite and discards a snapshot for another room", () => {
  const session = new RoomSession();
  for (const saved of [
    { ...persisted, roomCode: null },
    { ...persisted, joinToken: null },
  ]) {
    session.restore(saved);
    assert.equal(session.phase, "idle");
    assert.equal(session.wantsConnection, false);
    assert.equal(session.cache, null);
  }
  session.restore({
    ...persisted,
    roomState: { ...cached, roomCode: "OTHER1" },
  });
  assert.equal(session.phase, "recovering");
  assert.equal(session.cache, null);
});

test("only an unsent create can be retried automatically and cancellation respects its source", () => {
  const session = new RoomSession();
  const connection = openTransport();
  for (const source of ["popup", "share"] as const) {
    const pending = session.queueCreate(source);
    assert.equal(session.view(connection).pendingCreateRoom, true);
    assert.equal(session.accept(created, 1), false);
    session.disconnected();
    assert.equal(session.wantsConnection, true);
    assert.equal(pending(), true);
    assert.equal(session.nextRequest(1, null)?.type, "room:create");
    assert.equal(pending(), false);
    assert.equal(session.view(connection).pendingCreateRoom, true);
    assert.equal(session.nextRequest(1, null), null);
    assert.equal(session.cancelShareCreate("replace"), false);
    assert.equal(session.accept(created, 2), false);
    assert.equal(session.accept(joined, 1), false);
    session.disconnected();
    assert.equal(session.phase, "idle");
    assert.equal(session.nextRequest(2, null), null);
    assert.equal(session.accept(created, 1), false);
    session.queueCreate(source);
    assert.equal(session.cancelShareCreate("cancel"), source === "share");
    session.clear();
  }
  session.queueCreate("popup");
  session.nextRequest(1, null);
  assert.equal(session.accept(created, 1), true);
  assert.equal(session.target?.joinToken, "created-invite");
  assert.equal(session.phase, "awaiting-snapshot");
});

test("manual join intent owns neither a prior token nor unrelated errors", () => {
  const session = seedSession(new RoomSession());
  const connection = openTransport();
  const old = session.queueJoin(roomCode, "wrong");
  const current = session.queueJoin(" room01 ", " good ");
  assert.equal(old(), false);
  assert.equal(current(), true);
  assert.equal(session.saved().roomCode, null);
  assert.equal(session.access(connection).canStartShare, false);
  assert.equal(session.errorAction("rate_limited", false, 1), "ignore");
  assert.equal(session.accept(joined, 1), false);
  assert.deepEqual(session.nextRequest(1, null), {
    type: "room:join",
    payload: {
      roomCode,
      joinToken: "good",
      displayName: undefined,
      protocolVersion: PROTOCOL_VERSION,
    },
  });
  assert.equal(current(), false);
  assert.equal(session.view(connection).pendingJoinRoomCode, roomCode);
  assert.equal(session.view(connection).connected, true);
  assert.equal(session.errorAction("internal_error", true, 1), "ignore");
  assert.equal(session.errorAction("member_token_invalid", false, 1), "ignore");
  assert.equal(session.errorAction("internal_error", false, 1), "join-failed");
  assert.ok(session.accept(joined, 1));
  assert.equal(session.saved().joinToken, "good");
  assert.equal(session.view(connection).pendingJoinRoomCode, null);
});

test("session invalidation never authorizes retry without the old member token", () => {
  const session = seedSession(new RoomSession(), { socketGeneration: 1 });
  const transport = openTransport();
  transport.socket = { readyState: WebSocket.CLOSING } as WebSocket;
  assert.equal(session.access(transport).member, null);
  assert.equal(session.access(transport).snapshot, null);
  assert.equal(session.errorAction("member_token_invalid", false, 1), "forget");
  assert.equal(session.errorAction("member_token_invalid", true, 1), "forget");
  session.disconnected();
  const retry = session.nextRequest(2, null);
  assert.equal(retry?.type, "room:join");
  assert.ok(
    retry?.type === "room:join" &&
      retry.payload.memberToken === "member-token-1",
  );
  assert.equal(session.errorAction("join_token_invalid", false, 2), "forget");
  assert.equal(session.errorAction("member_token_invalid", false, 2), "forget");
});

test("a create waiting for its replacement share keeps only the latest valid bootstrap and newer playback", () => {
  const session = new RoomSession();
  session.queueCreate("share");
  session.nextRequest(1, null);
  assert.equal(session.accept(created, 1, false), false);
  assert.equal(session.phase, "awaiting-share");
  assert.equal(session.target, null);
  assert.equal(session.saved().roomCode, null);
  assert.equal(session.access(openTransport()).member, null);
  const full = (version: number) =>
    ({
      type: "room:state",
      payload: { ...cached, roomVersion: version },
    }) as const;
  const delta = (version: number) =>
    ({
      type: "room:playback-updated",
      payload: {
        roomCode,
        roomVersion: version,
        playback: {
          url: cached.sharedVideo!.url,
          currentTime: version,
          playState: "paused",
          playbackRate: 1,
          updatedAt: 1,
          serverTime: 1,
          actorId: "peer",
          seq: version,
        },
      },
    }) as const;
  for (let i = 1; i <= 30; i++) {
    session.stageCreationFrame(full(i), i, 1);
    session.stageCreationFrame(delta(i + 1), i + 1, 1);
  }
  session.stageCreationFrame(full(1), 99, 1);
  session.stageCreationFrame(delta(100), 100, 2);
  session.stageCreationFrame(
    {
      type: "room:state",
      payload: { ...cached, roomCode: "OTHER1", roomVersion: 200 },
    },
    102,
    1,
  );
  assert.equal(session.completeShareCreate(2), null);
  assert.deepEqual(session.completeShareCreate(1), {
    full: { message: full(30), receivedAtMs: 30 },
    playback: { message: delta(31), receivedAtMs: 31 },
  });
  assert.equal(session.phase, "awaiting-snapshot");
  assert.equal(session.completeShareCreate(1), null);
});

function remoteSeek() {
  const playback = {
    url: cached.sharedVideo!.url,
    currentTime: 5,
    playbackRate: 1,
    actorId: "remote",
    seq: 5,
    playState: "playing",
    serverTime: 1000,
    updatedAt: 1000,
  } satisfies PlaybackState;
  const seek = {
    ...cached,
    playback: { ...playback, syncIntent: "explicit-seek" },
  } satisfies RoomState;
  const tick = {
    ...cached,
    playback: { ...playback, seq: 6, currentTime: 5.1, serverTime: 1100 },
  };
  const room = seedSession(new RoomSession(), { roomCode, roomState: cached });
  return { room, seek, tick };
}

test("only uninterrupted playback on the same remote timeline can carry a pending seek", () => {
  const changes: Partial<PlaybackState>[] = [
    { actorId: "other" },
    { seq: 4 },
    { url: "https://www.bilibili.com/video/BV1xx411c7mD" },
    { currentTime: 4.99 },
    { currentTime: 9 },
    { playbackRate: 1.5 },
    { playState: "paused" },
    { playState: "buffering" },
    { serverTime: 900 },
    { serverTime: 7100, currentTime: 11.1 },
    { syncIntent: "explicit-ratechange" },
  ];
  for (const change of changes) {
    const { room, seek, tick } = remoteSeek();
    room.apply(seek, "playback", 0, 1);
    const changed = { ...tick, playback: { ...tick.playback, ...change } };
    assert.ok(room.apply(changed, "playback", 0, 2));
    assert.equal(
      room.forContent(changed, "broadcast"),
      changed,
      JSON.stringify(change),
    );
  }
  for (const mode of ["gap", "share", "self", "rejoin", "already sent"]) {
    const { room, seek, tick } = remoteSeek();
    if (mode === "self")
      seek.playback.actorId = tick.playback.actorId = "member-1";
    room.apply(seek, "full", 0, 1);
    if (mode === "share")
      tick.sharedVideo = { ...cached.sharedVideo!, sharedByMemberId: "other" };
    if (mode === "rejoin") seedSession(room, { roomCode, roomState: cached });
    if (mode === "already sent") {
      room.forContent(seek, "broadcast");
      room.apply({ ...seek, playback: { ...seek.playback } }, "full", 0, 1);
    }
    assert.ok(room.apply(tick, "full", 0, mode === "gap" ? 3 : 2));
    assert.equal(room.forContent(tick, "broadcast"), tick, mode);
  }
});

test("roster changes preserve a pending seek until fan-out, with or without room versions", () => {
  for (const versioned of [true, false]) {
    const { room, seek, tick } = remoteSeek();
    room.apply(seek, "full", 0, versioned ? 1 : undefined);
    room.apply(tick, "full", 0, versioned ? 2 : undefined);
    const roster = { ...tick, members: [] };
    room.apply(roster, "members", 0);
    assert.equal(
      room.forContent(roster, "read").playback?.syncIntent,
      "explicit-seek",
    );
    assert.equal(room.saved().roomState, roster);
    assert.equal(
      room.forContent(roster, "broadcast").playback?.syncIntent,
      "explicit-seek",
    );
    assert.equal(room.forContent(roster, "read"), roster);
    const later = {
      ...tick,
      playback: {
        ...tick.playback,
        seq: 7,
        currentTime: 5.2,
        serverTime: 1200,
      },
    };
    room.apply(later, "full", 0, versioned ? 3 : undefined);
    assert.equal(room.forContent(later, "broadcast"), later);
  }
});

test("a pending seek follows the original timeline across a burst", () => {
  const { room, seek, tick } = remoteSeek();
  room.apply(seek, "full", 0, 1);
  for (const seq of [6, 7, 8]) {
    const state = {
      ...tick,
      playback: {
        ...tick.playback,
        seq,
        serverTime: 1000,
        currentTime: 5 + (seq - 5) * 0.08,
      },
    };
    room.apply(state, "playback", 0, seq - 4);
    assert.equal(
      room.forContent(state, "read").playback?.syncIntent,
      seq === 8 ? undefined : "explicit-seek",
    );
  }
});
