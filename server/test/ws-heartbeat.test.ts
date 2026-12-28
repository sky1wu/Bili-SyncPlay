import assert from "node:assert/strict";
import test from "node:test";
import {
  createWsHeartbeat,
  type HeartbeatSocket,
  type WsHeartbeatTimeout,
} from "../src/ws-heartbeat.js";
import type { AttachedSession, LogEvent, Session } from "../src/types.js";

type FakeSocket = HeartbeatSocket & {
  pingCount: number;
  terminated: boolean;
  emit: (event: "pong" | "close") => void;
};

function createFakeSocket(
  overrides: Partial<HeartbeatSocket> = {},
): FakeSocket {
  const listeners = new Map<"pong" | "close", Array<() => void>>();
  const socket: FakeSocket = {
    readyState: 1,
    OPEN: 1,
    pingCount: 0,
    terminated: false,
    ping() {
      socket.pingCount += 1;
    },
    terminate() {
      socket.terminated = true;
      socket.emit("close");
    },
    on(event, listener) {
      const bucket = listeners.get(event) ?? [];
      bucket.push(listener);
      listeners.set(event, bucket);
      return socket;
    },
    emit(event) {
      for (const listener of listeners.get(event) ?? []) {
        listener();
      }
    },
    ...overrides,
  };
  return socket;
}

function createSession(id: string, roomCode: string | null = null): Session {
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
    instanceId: "test-node",
    remoteAddress: null,
    origin: null,
    roomCode,
    memberId: null,
    memberToken: null,
    displayName: id,
    joinedAt: null,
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

function createHeartbeatHarness(options?: {
  enabled?: boolean;
  monotonicNow?: () => number;
}) {
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const timeouts: WsHeartbeatTimeout[] = [];
  const logEvent: LogEvent = (event, data) => {
    events.push({ event, data });
  };
  const heartbeat = createWsHeartbeat({
    enabled: options?.enabled ?? true,
    intervalMs: 30_000,
    logEvent,
    monotonicNow: options?.monotonicNow,
    onTimeout: (timeout) => timeouts.push(timeout),
  });
  return { heartbeat, events, timeouts };
}

test("ws heartbeat pings tracked sockets and keeps responsive ones alive", () => {
  const { heartbeat, events } = createHeartbeatHarness();
  const socket = createFakeSocket();
  heartbeat.track(socket, createSession("session-1"));

  for (let sweep = 0; sweep < 5; sweep += 1) {
    const terminated = heartbeat.sweepNow();
    assert.equal(terminated, 0);
    socket.emit("pong");
  }

  assert.equal(socket.pingCount, 5);
  assert.equal(socket.terminated, false);
  assert.equal(events.length, 0);
});

test("ws heartbeat terminates a socket after two consecutive missed pongs", () => {
  let now = 1_000;
  const { heartbeat, events, timeouts } = createHeartbeatHarness({
    monotonicNow: () => now,
  });
  const socket = createFakeSocket();
  const session = createSession("session-1", "ROOM01");
  heartbeat.track(socket, session);
  session.memberId = "member-1";
  socket.on("close", () => {
    session.memberId = null;
  });

  assert.equal(heartbeat.sweepNow(), 0);
  assert.equal(heartbeat.sweepNow(), 0);
  assert.equal(socket.terminated, false);

  now += 72_500;
  assert.equal(heartbeat.sweepNow(), 1);
  assert.deepEqual(timeouts, [
    { memberId: "member-1", origin: null, ageMs: 72_500 },
  ]);
  assert.equal(socket.terminated, true);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.event, "ws_heartbeat_timeout_terminated");
  assert.equal(events[0]?.data.sessionId, "session-1");
  assert.equal(events[0]?.data.roomCode, "ROOM01");
  assert.equal(events[0]?.data.missedPongs, 2);
});

test("ws heartbeat resets the miss counter when a late pong arrives", () => {
  const { heartbeat } = createHeartbeatHarness();
  const socket = createFakeSocket();
  heartbeat.track(socket, createSession("session-1"));

  assert.equal(heartbeat.sweepNow(), 0);
  assert.equal(heartbeat.sweepNow(), 0);
  socket.emit("pong");

  assert.equal(heartbeat.sweepNow(), 0);
  assert.equal(heartbeat.sweepNow(), 0);
  assert.equal(socket.terminated, false);
});

test("ws heartbeat stops tracking sockets that close normally", () => {
  const { heartbeat } = createHeartbeatHarness();
  const socket = createFakeSocket();
  heartbeat.track(socket, createSession("session-1"));

  assert.equal(heartbeat.sweepNow(), 0);
  socket.emit("close");

  for (let sweep = 0; sweep < 3; sweep += 1) {
    assert.equal(heartbeat.sweepNow(), 0);
  }
  assert.equal(socket.pingCount, 1);
  assert.equal(socket.terminated, false);
});

test("ws heartbeat leaves a closing transport to the close handshake at any point in the sweep cycle", () => {
  for (const missed of [0, 1, 2]) {
    const { heartbeat, events, timeouts } = createHeartbeatHarness();
    const old = createFakeSocket();
    const session = createSession("old", "ROOM01");
    session.memberId = "member-1";
    heartbeat.track(old, session);
    for (let i = 0; i < missed; i++) heartbeat.sweepNow();

    old.readyState = 2; // CLOSING, before the close event.
    for (let i = 0; i < 3; i++) assert.equal(heartbeat.sweepNow(), 0);
    old.readyState = 3;
    assert.equal(heartbeat.sweepNow(), 0);
    old.emit("close");
    assert.equal(old.pingCount, missed);
    assert.equal(old.terminated, false);
    assert.deepEqual(events, []);
    assert.deepEqual(timeouts, []);
  }
});

test("ws heartbeat sweep survives a terminate() throw, keeps the socket tracked, and retries", () => {
  const { heartbeat, events, timeouts } = createHeartbeatHarness();
  let failTerminate = true;
  const throwingSocket = createFakeSocket();
  throwingSocket.terminate = () => {
    if (failTerminate) {
      throw new Error("stream already destroyed");
    }
    throwingSocket.terminated = true;
    throwingSocket.emit("close");
  };
  const healthySocket = createFakeSocket();
  heartbeat.track(throwingSocket, createSession("session-throwing"));
  heartbeat.track(healthySocket, createSession("session-healthy"));

  heartbeat.sweepNow();
  healthySocket.emit("pong");
  heartbeat.sweepNow();
  healthySocket.emit("pong");

  // 3rd sweep: threshold reached, terminate throws — the sweep must not
  // crash, the healthy socket must still be pinged, and the failed socket
  // must stay tracked instead of being silently abandoned.
  assert.equal(heartbeat.sweepNow(), 0);
  healthySocket.emit("pong");
  const failure = events.find((e) => e.event === "ws_heartbeat_sweep_failed");
  assert.ok(failure);
  assert.equal(failure.data.sessionId, "session-throwing");
  assert.equal(failure.data.error, "stream already destroyed");
  assert.equal(throwingSocket.terminated, false);
  assert.equal(timeouts.length, 0);
  assert.equal(healthySocket.pingCount, 3);
  assert.equal(healthySocket.terminated, false);

  // 4th sweep retries the terminate; once it succeeds the ghost is reaped.
  failTerminate = false;
  assert.equal(heartbeat.sweepNow(), 1);
  assert.equal(throwingSocket.terminated, true);
  assert.equal(timeouts.length, 1);
});

test("ws heartbeat tracks nothing when disabled", () => {
  const { heartbeat, events } = createHeartbeatHarness({ enabled: false });
  const socket = createFakeSocket();
  heartbeat.track(socket, createSession("session-1"));

  for (let sweep = 0; sweep < 4; sweep += 1) {
    assert.equal(heartbeat.sweepNow(), 0);
  }
  assert.equal(socket.pingCount, 0);
  assert.equal(socket.terminated, false);
  assert.equal(events.length, 0);
});
