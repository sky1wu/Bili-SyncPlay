import {
  notifyContentTabs,
  type ContentNotification,
} from "../src/background/content-bus";
import {
  createControllerHarness as createSyncHarness,
  createVideo,
  installWindowStub,
} from "./sync-controller-fixture";
import { seedSession } from "./room-session-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  PROTOCOL_VERSION,
  type RoomState,
  type ServerMessage,
} from "@bili-syncplay/protocol";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";
import {
  installClockStubs,
  installMonotonicTimers,
  installFakeSelfTimers,
} from "./clock-stubs";
import { createShareController } from "../src/background/share-controller";
import { createRoomRefreshController } from "../src/background/room-refresh-controller";
import { createRoomSessionController } from "../src/background/room-session-controller";
import { createServerUrlController } from "../src/background/server-url-controller";
import { getActivePendingLocalShareUrl } from "../src/background/room-state";
import { setLocaleForTests } from "../src/shared/i18n";

function seedConnectedSession(
  state: ReturnType<typeof createBackgroundRuntimeState>,
  options?: Parameters<typeof seedSession>[1],
) {
  state.connection.connected = true;
  return seedSession(state.room.session, options);
}

function createControllerHarness(options?: {
  bootstrapRoomStateTimeoutMs?: number;
  realShares?: boolean;
  notifyContentScripts?: (read: ContentNotification) => Promise<void>;
  onConnect?: () => void;
  canReuseSocketForJoin?: () => boolean;
  persistState?: (callCount: number) => Promise<void> | void;
  getMonotonicNow?: () => number;
  getActivePendingLocalShareUrl?: () => string | null;
  onEnsureSharedVideoOpen?: () => void;
}) {
  const runtimeState = createBackgroundRuntimeState();
  runtimeState.connection.socket = {
    readyState: WebSocket.OPEN,
    close() {},
  } as WebSocket;
  const sendToServerCalls: Array<unknown> = [];
  const notifyContentMessages: Array<unknown> = [];
  const persistReasons: string[] = [];
  const logs: string[] = [];
  const ensureSharedVideoOpenCalls: RoomState[] = [];
  const clearPendingLocalShareReasons: string[] = [];
  const compensateCalls: Array<{
    state: RoomState;
    anchorAtMs: number | undefined;
  }> = [];
  const arrivalMarks: Array<{
    roomCode: string;
    relayAnchorMs?: number;
    currentTime: number | undefined;
    atMs: number;
    persistCallsSoFar: number;
  }> = [];
  const roomLifecycleResets: Array<{ action: string; reason: string }> = [];
  let connectCalls = 0;
  let disconnectCalls = 0;
  let notifyAllCalls = 0;
  let resetReconnectCalls = 0;
  let retryConnectionCalls = 0;

  const roomRefresh = createRoomRefreshController({
    connectionState: runtimeState.connection,
    roomSessionState: runtimeState.room,
    sendToServer: (message) => sendToServerCalls.push(message),
    getMonotonicNow: options?.getMonotonicNow,
  });
  const sharing = createShareController({
    connectionState: runtimeState.connection,
    roomSessionState: runtimeState.room,
    shareState: runtimeState.share,
    onShareSettled: roomRefresh.onShareSettled,
    sendToServer: (message) => sendToServerCalls.push(message),
    nextSeq: () => 1,
    log: () => {},
    connect: async () => {},
    createRoomForShare: (): Promise<void> => controller.createRoomForShare(),
    cancelRoomForShare: (reason): void => controller.cancelRoomForShare(reason),
    notifyAll: () => {},
    rememberSharedSourceTab: () => {},
  });
  const controller = createRoomSessionController({
    roomRefresh,
    connectionState: runtimeState.connection,
    roomSessionState: runtimeState.room,
    shareState: runtimeState.share,
    log: (_scope, message) => {
      logs.push(message);
    },
    notifyAll: () => {
      notifyAllCalls += 1;
    },
    persistState: async () => {
      persistReasons.push("persisted");
      await options?.persistState?.(persistReasons.length);
    },
    sendToServer: (message) => {
      sendToServerCalls.push(message);
    },
    connect: async () => {
      connectCalls += 1;
      runtimeState.connection.connected = true;
      options?.onConnect?.();
    },
    canReuseSocketForJoin: options?.canReuseSocketForJoin ?? (() => true),
    disconnectSocket: () => {
      disconnectCalls += 1;
      runtimeState.connection.connected = false;
    },
    retryConnection: () => {
      retryConnectionCalls += 1;
      runtimeState.connection.connected = false;
    },
    resetReconnectState: () => {
      resetReconnectCalls += 1;
    },
    resetRoomLifecycleTransientState: (action, reason) => {
      roomLifecycleResets.push({ action, reason });
    },
    handleShareReply: () => false,
    onRoomEstablished: () => {
      logs.push("flushed-pending-share");
    },
    ensureSharedVideoOpen: async (state) => {
      ensureSharedVideoOpenCalls.push(state);
      options?.onEnsureSharedVideoOpen?.();
    },
    notifyContentScripts:
      options?.notifyContentScripts ??
      (async (read) => {
        const message = read();
        if (message) notifyContentMessages.push(message);
      }),
    compensateRoomState: (state, anchorAtMs) => {
      compensateCalls.push({ state, anchorAtMs });
      return state;
    },
    markPlaybackArrival: (playback, atMs, roomCode, relayAnchorMs) => {
      arrivalMarks.push({
        roomCode,
        relayAnchorMs,
        currentTime: playback?.currentTime,
        atMs,
        persistCallsSoFar: persistReasons.length,
      });
    },
    confirmShareSnapshot: () => {
      clearPendingLocalShareReasons.push("share confirmation received");
      runtimeState.share.pendingLocalShareUrl = null;
      runtimeState.share.pendingLocalShareExpiresAt = null;
    },
    expirePendingLocalShareIfNeeded: () => {},
    // Stands in for the share controller, which owns the marker's clock. The
    // default reproduces the wall-clock expiry the older tests below set up; a
    // test that cares which clock answers overrides it.
    getActivePendingLocalShareUrl:
      options?.getActivePendingLocalShareUrl ??
      (() =>
        getActivePendingLocalShareUrl({
          pendingLocalShareUrl: runtimeState.share.pendingLocalShareUrl,
          pendingLocalShareExpiresAt:
            runtimeState.share.pendingLocalShareExpiresAt,
          now: Date.now(),
        })),
    normalizeUrl: (url) => url?.trim() ?? null,
    logServerError: (code, message) => {
      logs.push(`server-error:${code}:${message}`);
    },
    shareToastTtlMs: 8_000,
    getMonotonicNow: options?.getMonotonicNow,
    bootstrapRoomStateTimeoutMs: options?.bootstrapRoomStateTimeoutMs,
    ...(options?.realShares ? sharing : {}),
  });

  return {
    runtimeState,
    sharing,
    roomRefresh,
    controller,
    sendToServerCalls,
    notifyContentMessages,
    persistReasons,
    logs,
    ensureSharedVideoOpenCalls,
    clearPendingLocalShareReasons,
    compensateCalls,
    arrivalMarks,
    roomLifecycleResets,
    get connectCalls() {
      return connectCalls;
    },
    get disconnectCalls() {
      return disconnectCalls;
    },
    get notifyAllCalls() {
      return notifyAllCalls;
    },
    get retryConnectionCalls() {
      return retryConnectionCalls;
    },
    get resetReconnectCalls() {
      return resetReconnectCalls;
    },
  };
}

for (const code of [
  "room_full",
  "rate_limited",
  "internal_error",
  "invalid_message",
  "unsupported_protocol_version",
  "room_not_found",
  "join_token_invalid",
] as const) {
  test(`explicit join rejected with ${code} releases the popup and allows a real retry`, async () => {
    const h = createControllerHarness();
    const { room, connection } = h.runtimeState;
    const first = h.controller.requestJoinRoom("ROOM01", "bad");
    await nextTurn();
    assert.equal(room.session.phase, "joining");
    await h.controller.handleServerMessage({
      type: "error",
      payload: { code, message: "Join rejected" },
    });
    await first;
    assert.equal(room.session.pendingJoin, null);
    assert.equal(room.session.phase, "idle");
    assert.equal(room.session.saved().roomCode, null);
    assert.ok(connection.lastError);
    assert.equal(h.disconnectCalls, 0);

    const retry = h.controller.requestJoinRoom("ROOM02", "good");
    await nextTurn();
    assert.equal(h.sendToServerCalls.length, 2);
    await h.controller.handleServerMessage({
      type: "room:joined",
      payload: { roomCode: "ROOM02", memberId: "member", memberToken: "token" },
    });
    await retry;
    assert.equal(room.session.saved().roomCode, "ROOM02");
    assert.equal(room.session.saved().joinToken, "good");
    assert.equal(room.session.pendingJoin, null);
    assert.equal(connection.lastError, null);
  });
}

test("a timed out join retires its transport before retry even without a popup waiter", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = createControllerHarness();
  const join = h.controller.requestJoinRoom("ROOM01", "old");
  await nextTurn();
  t.mock.timers.tick(3000);
  await join;
  assert.equal(h.runtimeState.room.session.pendingJoin, null);
  assert.equal(h.runtimeState.room.session.joiningRoom(0), null);
  assert.equal(h.disconnectCalls, 1);
  assert.ok(h.runtimeState.connection.lastError);
  await h.controller.requestCreateRoom();
  assert.equal(h.sendToServerCalls.length, 2);
});

test("another request during persistence forces a clean socket before sending the join", async () => {
  let clean = true;
  const h = createControllerHarness({
    canReuseSocketForJoin: () => clean,
    persistState: () => {
      clean = false;
    },
  });
  h.runtimeState.connection.connected = true;
  const join = h.controller.requestJoinRoom("ROOM01", "token");
  await nextTurn();
  assert.equal(h.disconnectCalls, 1);
  assert.equal(h.sendToServerCalls.length, 1);
  await h.controller.requestLeaveRoom();
  await join;
});

test("a reply during socket open settles the same join even before connect returns", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = createControllerHarness({
    onConnect: () => {
      h.controller.onSocketOpen();
      void h.controller.handleServerMessage({
        type: "error",
        payload: { code: "room_full", message: "full" },
      });
    },
  });
  await h.controller.requestJoinRoom("ROOM01", "token");
  assert.equal(h.runtimeState.room.session.pendingJoin, null);
  assert.equal(h.sendToServerCalls.length, 1);
  const error = h.runtimeState.connection.lastError;
  assert.ok(error);
  t.mock.timers.tick(3000);
  assert.equal(h.runtimeState.connection.lastError, error);
  assert.equal(h.disconnectCalls, 0);
});

test("only replies to a sent join can settle it, and losing the socket releases it", async () => {
  const h = createControllerHarness();
  const { room, connection } = h.runtimeState;
  const join = h.controller.requestJoinRoom("ROOM01", "token");
  await h.controller.handleServerMessage({
    type: "error",
    payload: { code: "rate_limited", message: "previous operation" },
  });
  await nextTurn();
  assert.equal(room.session.phase, "joining");
  await h.controller.handleServerMessage({
    type: "error",
    payload: {
      code: "rate_limited",
      message: "previous share",
      shareRequestId: 1,
    },
  });
  for (const code of ["member_token_invalid", "not_in_room"] as const) {
    await h.controller.handleServerMessage({
      type: "error",
      payload: { code, message: "not a join" },
    });
  }
  await h.controller.handleServerMessage({
    type: "room:joined",
    payload: { roomCode: "OLD", memberId: "old", memberToken: "old" },
  });
  assert.equal(room.session.pendingJoin?.roomCode, "ROOM01");
  assert.equal(room.session.saved().roomCode, null);
  assert.equal(connection.lastError, null);
  connection.connected = false;
  connection.lastError = "disconnected";
  h.controller.onSocketClosed();
  await join;
  assert.equal(room.session.pendingJoin, null);
  assert.equal(connection.lastError, "disconnected");
});

test("a timed out preflight cannot resume into a later join to the same room", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = createControllerHarness({
    persistState: (n) => (n === 1 ? blocked : undefined),
  });
  const first = h.controller.requestJoinRoom("ROOM01", "old");
  t.mock.timers.tick(3000);
  await first;
  const retry = h.controller.requestJoinRoom("ROOM01", "new");
  release();
  await nextTurn();
  assert.equal(h.connectCalls, 1);
  assert.equal(h.sendToServerCalls.length, 1);
  assert.equal(h.runtimeState.room.session.pendingJoin?.joinToken, "new");
  await h.controller.handleServerMessage({
    type: "room:joined",
    payload: { roomCode: "ROOM01", memberId: "member", memberToken: "token" },
  });
  await retry;
  t.mock.timers.tick(3000);
  assert.equal(h.runtimeState.room.session.saved().joinToken, "new");
  assert.equal(h.runtimeState.connection.lastError, null);
});

function rejoinStoredRoom() {
  const h = createControllerHarness();
  const { room, connection } = h.runtimeState;
  connection.connected = true;
  seedSession(room.session, {
    phase: "recovering",
    joinToken: "join",
    memberToken: "member",
    memberId: "id",
    roomState: {
      roomCode: "ROOM01",
      sharedVideo: null,
      playback: null,
      members: [{ id: "id", name: "Bob" }],
    },
  });
  h.controller.onSocketOpen();
  return h;
}

const rejoined = {
  type: "room:joined",
  payload: { roomCode: "ROOM01", memberId: "id", memberToken: "renewed" },
} satisfies ServerMessage;

for (const code of ["room_full", "internal_error", "rate_limited"] as const) {
  test(`automatic rejoin retries ${code} with its identity until room:joined`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = rejoinStoredRoom();
    const { room, connection } = h.runtimeState;
    await h.controller.handleServerMessage({
      type: "room:member-joined",
      payload: { roomCode: "ROOM01", member: { id: "stale", name: "Old" } },
    });
    await h.controller.handleServerMessage({
      type: "error",
      payload: { code, message: "retry" },
    });
    assert.equal(h.retryConnectionCalls, 1);
    assert.equal(connection.connected, false);
    assert.ok(connection.lastError);
    assert.equal(room.session.joiningRoom(0), null);
    assert.equal(room.session.saved().memberToken, "member");
    assert.equal(room.session.saved().memberId, "id");
    assert.equal(room.session.saved().joinToken, "join");
    assert.equal(room.session.saved().roomCode, "ROOM01");
    assert.equal(h.resetReconnectCalls, 0);
    await h.controller.handleServerMessage(rejoined);
    assert.equal(
      room.session.saved().memberToken,
      "member",
      "late acceptance ignored",
    );
    t.mock.timers.tick(3000);
    assert.equal(h.retryConnectionCalls, 1);

    connection.connected = true;
    h.controller.onSocketOpen();
    assert.deepEqual(h.sendToServerCalls[1], h.sendToServerCalls[0]);
    await h.controller.handleServerMessage(rejoined);
    assert.equal(room.session.saved().memberToken, "renewed");
    assert.equal(h.resetReconnectCalls, 1);
    assert.equal(connection.lastError, null);
    await h.controller.handleServerMessage({
      type: "room:state",
      payload: {
        roomCode: "ROOM01",
        sharedVideo: null,
        playback: null,
        members: [],
      },
    });
    assert.deepEqual(room.session.cache?.members, []);
    await h.controller.handleServerMessage({
      type: "error",
      payload: { code, message: "ordinary operation" },
    });
    t.mock.timers.tick(10_000);
    assert.equal(h.retryConnectionCalls, 1);
    assert.ok(connection.lastError);
    assert.equal(room.session.saved().memberToken, "renewed");
    assert.equal(connection.connected, true);
  });
}

test("leaving after room_full clears the rejection and cancels backoff", async () => {
  const h = rejoinStoredRoom();
  await h.controller.handleServerMessage({
    type: "error",
    payload: { code: "room_full", message: "full" },
  });
  assert.ok(h.runtimeState.connection.lastError);
  await h.controller.requestLeaveRoom();
  assert.equal(h.runtimeState.connection.lastError, null);
  assert.equal(h.runtimeState.room.session.saved().roomCode, null);
  assert.equal(h.resetReconnectCalls, 1);
  assert.equal(h.sendToServerCalls.length, 1);
});

test("changing to another endpoint clears a pending rejoin before saving the new server", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const target of [
    "wss://other.invalid/room",
    "ws://origin.invalid/room",
    "wss://origin.invalid/other",
    "wss://origin.invalid:9443/room",
  ]) {
    const h = rejoinStoredRoom();
    const { connection, room, share } = h.runtimeState;
    connection.serverUrl = "wss://origin.invalid/room";
    let saved = false;
    const urls = createServerUrlController({
      connectionState: connection,
      roomSessionState: room,
      shareState: share,
      persistProfileState: async () => {
        assert.equal(h.persistReasons.length, 1);
        assert.equal(room.session.saved().joinToken, null);
        assert.equal(room.session.saved().memberToken, null);
        saved = true;
      },
      notifyAll: () => {},
      connect: async () =>
        assert.fail("a new endpoint must not inherit the old room"),
      clearCurrentRoomContext: h.controller.clearCurrentRoomContext,
      onSocketClosed: h.controller.onSocketClosed,
      resetReconnectState: () => {},
      stopClockSyncTimer: () => {},
      clearPendingLocalShare: () => {},
      log: () => {},
      logInvalidServerUrl: () => {},
    });
    await urls.updateServerUrl(target);
    await h.controller.handleServerMessage(rejoined);
    t.mock.timers.tick(10_000);
    assert.ok(saved);
    assert.equal(connection.serverUrl, target);
    assert.equal(room.session.saved().roomCode, null);
    assert.equal(h.retryConnectionCalls, 0);
  }
});

test("only an untagged response to the active rejoin can decide membership", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = rejoinStoredRoom();
  const { room } = h.runtimeState;
  const old = room.session.cache;
  await h.controller.handleServerMessage({
    type: "error",
    payload: { code: "internal_error", message: "share", shareRequestId: 1 },
  });
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM01",
      sharedVideo: null,
      playback: null,
      members: [],
    },
  });
  assert.equal(room.session.cache, old);
  assert.equal(h.notifyContentMessages.length, 0);
  assert.equal(h.retryConnectionCalls, 0);
  assert.equal(h.runtimeState.connection.lastError, null);
  await h.controller.handleServerMessage(rejoined);
  t.mock.timers.tick(10_000);
  assert.equal(h.retryConnectionCalls, 0);
  assert.equal(room.session.saved().memberToken, "renewed");
});

test("a silent rejoin retries once, while socket loss and room actions cancel its deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of [
    "timeout",
    "drop",
    "leave",
    "create",
    "join",
  ] as const) {
    const h = rejoinStoredRoom();
    const { room } = h.runtimeState;
    if (action === "drop") h.controller.onSocketClosed();
    if (action === "leave") await h.controller.requestLeaveRoom();
    if (action === "create") {
      await h.controller.requestCreateRoom();
      await h.controller.handleServerMessage(creationReply);
    }
    if (action === "join") {
      const joined = h.controller.requestJoinRoom("ROOM02", "new");
      await nextTurn();
      await h.controller.handleServerMessage(rejoined);
      assert.equal(room.session.pendingJoin?.roomCode, "ROOM02");
      await h.controller.handleServerMessage({
        type: "room:joined",
        payload: { ...rejoined.payload, roomCode: "ROOM02" },
      });
      await joined;
    }
    t.mock.timers.tick(10_000);
    assert.equal(h.retryConnectionCalls, action === "timeout" ? 1 : 0, action);
    assert.equal(room.session.joiningRoom(0), null);
    if (action === "leave") assert.equal(h.sendToServerCalls.length, 1);
    if (action === "drop" || action === "timeout") {
      assert.equal(room.session.saved().memberToken, "member");
    } else {
      assert.equal(h.disconnectCalls, 1, action);
      assert.equal(
        room.session.saved().roomCode,
        action === "join"
          ? "ROOM02"
          : action === "create"
            ? creationReply.payload.roomCode
            : null,
      );
    }
  }
});

for (const code of [
  "room_not_found",
  "join_token_invalid",
  "unsupported_protocol_version",
] as const) {
  test(`automatic rejoin stops on ${code} and forgets invalid credentials`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = rejoinStoredRoom();
    await h.controller.handleServerMessage({
      type: "error",
      payload: { code, message: "invalid" },
    });
    t.mock.timers.tick(10_000);
    assert.equal(h.retryConnectionCalls, 0);
    const { room } = h.runtimeState;
    assert.equal(room.session.saved().roomCode, null);
    assert.equal(room.session.saved().joinToken, null);
    assert.equal(room.session.saved().memberToken, null);
    assert.equal(room.session.cache, null);
    assert.ok(h.runtimeState.connection.lastError);
  });
}

test("an old room delivery cannot resume when the socket closes or is replaced during storage", async () => {
  for (const phase of [
    "close",
    "replace",
    "after-open",
    "closing",
    "error",
  ] as const) {
    for (const kind of ["state", "member"] as const) {
      const h = createControllerHarness({
        onEnsureSharedVideoOpen: () => {
          if (phase === "after-open")
            h.runtimeState.connection.socketGeneration++;
        },
      });
      const payload = {
        roomCode: "ROOM01",
        playback: null,
        sharedVideo: null,
        members: [],
      };
      h.runtimeState.connection.connected = true;
      seedSession(h.runtimeState.room.session, { roomState: payload });
      const delivery = h.controller.handleServerMessage(
        kind === "state"
          ? { type: "room:state", payload }
          : {
              type: "room:member-joined",
              payload: {
                roomCode: payload.roomCode,
                member: { id: "alice", name: "Alice" },
              },
            },
      );
      if (phase === "close") h.controller.onSocketClosed();
      else if (phase === "closing")
        h.runtimeState.connection.socket = {
          readyState: WebSocket.CLOSING,
        } as WebSocket;
      else if (phase === "error") h.runtimeState.connection.connected = false;
      else if (phase === "replace" || kind === "member")
        h.runtimeState.connection.socketGeneration++;
      await delivery;
      assert.equal(h.notifyContentMessages.length, 0, kind);
      assert.equal(
        h.ensureSharedVideoOpenCalls.length,
        phase === "after-open" && kind === "state" ? 1 : 0,
        kind,
      );
    }
  }
});

function pendingStorage() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const creationReply = {
  type: "room:created",
  payload: {
    roomCode: "CREATED",
    joinToken: "invite",
    memberId: "new",
    memberToken: "fresh",
    serverProtocolVersion: PROTOCOL_VERSION,
  },
} satisfies ServerMessage;

test("a duplicate room:created cannot reset a live membership or restart bootstrap", async () => {
  const h = createControllerHarness();
  await h.controller.requestCreateRoom();
  await h.controller.handleServerMessage(creationReply);
  await h.controller.handleServerMessage(creationReply);
  assert.equal(h.persistReasons.length, 2);
  assert.equal(
    h.logs.filter((line) => line === "flushed-pending-share").length,
    1,
  );
});

test("an interrupted create retires its reply before the next room action", async () => {
  const h = createControllerHarness();
  await h.controller.requestCreateRoom();
  h.runtimeState.connection.connected = false;
  h.controller.onSocketClosed();
  await h.controller.handleServerMessage(creationReply);
  assert.equal(h.persistReasons.length, 1);
  assert.equal(h.logs.includes("flushed-pending-share"), false);
});

test("a rejected create cannot be revived by an uncorrelated late acknowledgement", async () => {
  const h = createControllerHarness();
  await h.controller.requestCreateRoom();
  await h.controller.handleServerMessage({
    type: "error",
    payload: { code: "internal_error", message: "failed" },
  });
  await h.controller.handleServerMessage(creationReply);
  assert.ok(h.runtimeState.connection.lastError);
  assert.equal(h.persistReasons.length, 1);
});

test("failed create preparation releases the popup and permits a new action", async () => {
  for (const stage of ["storage", "probe"]) {
    let first = true;
    const reject = () => {
      if (first) throw new Error("interrupted");
    };
    const h = createControllerHarness({
      persistState: stage === "storage" ? reject : undefined,
      onConnect: stage === "probe" ? reject : undefined,
    });
    await h.controller.requestCreateRoom();
    assert.equal(h.runtimeState.room.session.phase, "idle");
    assert.ok(h.runtimeState.connection.lastError);
    assert.equal(h.sendToServerCalls.length, 0);
    first = false;
    await h.controller.requestCreateRoom();
    assert.equal(h.sendToServerCalls.length, 1);
  }
});

test("a dispatched create remains pending until its own reply or deadline", async (t) => {
  const advance = installMonotonicTimers(t);
  const h = createControllerHarness();
  await h.controller.requestCreateRoom();
  const { connection, room } = h.runtimeState;
  assert.equal(room.session.view(connection).pendingCreateRoom, true);
  await h.controller.requestCreateRoom();
  assert.equal(h.sendToServerCalls.length, 1);
  advance(10_000);
  assert.equal(room.session.phase, "idle");
  assert.equal(room.session.view(connection).pendingCreateRoom, false);
  assert.equal(h.disconnectCalls, 1);
  assert.equal(h.retryConnectionCalls, 0);
  await h.controller.handleServerMessage(creationReply);
  assert.equal(room.session.target, null);
  await h.controller.requestCreateRoom();
  await h.controller.handleServerMessage(creationReply);
  advance(20_000);
  assert.equal(room.session.phase, "awaiting-snapshot");
  assert.equal(h.disconnectCalls, 1);
});

test("a share deadline or failed replacement read retires an outstanding creation before its reply", async (t) => {
  const clock = installClockStubs({ wall: 0, monotonic: 0 });
  t.after(clock.restore);
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  for (const mode of ["late-ack", "replacement-failed"] as const) {
    const h = createControllerHarness({ realShares: true });
    const initial = h.sharing.requestManualShare(
      async () => ({
        ok: true,
        tabId: 1,
        payload: { video: localVideo, playback: null },
      }),
      () => null,
    );
    await nextTurn();
    assert.equal(h.runtimeState.room.session.phase, "creating");
    if (mode === "late-ack") clock.clocks.monotonic += 10_020;
    else {
      const next = await h.sharing.requestManualShare(
        async () => ({
          ok: false,
          tabId: 2,
          payload: null,
          error: "read failed",
        }),
        () => null,
      );
      assert.equal(next.ok, false);
    }
    await h.controller.handleServerMessage(creationReply);
    assert.equal((await initial).ok, false);
    assert.equal(h.runtimeState.room.session.phase, "idle", mode);
    assert.equal(h.sendToServerCalls.length, 1);
    assert.equal(h.disconnectCalls, 1);
  }
});

test("a late dispatch cannot deliver an obsolete full or member snapshot after tabs.query", async (t) => {
  const original = globalThis.chrome;
  t.after(() => {
    Object.assign(globalThis, { chrome: original });
  });
  for (const mode of ["leave", "switch", "member", "newer", "unrelated"]) {
    const gate = pendingStorage();
    let first = true;
    const delivered: RoomState[] = [];
    Object.assign(globalThis, {
      chrome: {
        tabs: {
          query: async () => {
            if (first) {
              first = false;
              await gate.promise;
            }
            return [{ id: 1 }];
          },
          sendMessage: async (_id: number, message: { payload: RoomState }) => {
            delivered.push(message.payload);
          },
        },
      },
    });
    const h = deltaHarness({
      notifyContentScripts: (read) => notifyContentTabs(read, []),
    });
    const old = h.controller.handleServerMessage({
      type: "room:state",
      payload: { ...baseline, roomVersion: 1 },
    });
    await nextTurn();
    assert.equal(first, false);
    assert.equal(h.compensateCalls.length, 0);
    if (mode === "leave" || mode === "switch")
      await h.controller.requestLeaveRoom();
    if (mode === "switch") {
      const next = h.controller.requestJoinRoom("ROOM01", "new");
      await nextTurn();
      await h.controller.handleServerMessage(rejoined);
      await next;
      await h.controller.handleServerMessage({
        type: "room:state",
        payload: { ...baseline, roomCode: "ROOM01" },
      });
    }
    if (mode === "member")
      await h.controller.handleServerMessage({
        type: "room:member-joined",
        payload: {
          roomCode: baseline.roomCode,
          member: { id: "late", name: "Carol" },
        },
      });
    if (mode === "newer")
      await h.controller.handleServerMessage(playbackDelta(2));
    if (mode === "unrelated") {
      h.runtimeState.connection.lastError = "unrelated";
      h.roomRefresh.requestRead();
    }
    gate.resolve();
    await old;
    assert.equal(delivered.length, mode === "leave" ? 0 : 1, mode);
    if (mode === "switch") assert.equal(delivered[0].roomCode, "ROOM01");
    if (mode === "newer") assert.equal(delivered[0].playback?.currentTime, 2);
    if (mode === "member") assert.equal(delivered[0].members.length, 2);
    if (mode === "unrelated") assert.deepEqual(delivered[0], baseline);
    h.roomRefresh.cancel();
  }
});

test("a replacement read and its create reply can arrive in either order without exposing an empty room", async (t) => {
  const advance = installMonotonicTimers(t);
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  for (const mode of [
    "valid",
    "failed",
    "error",
    "timeout",
    "leave",
    "replaced",
  ] as const) {
    const h = createControllerHarness({ realShares: true });
    const { room, connection } = h.runtimeState;
    const gate = pendingStorage();
    const share = () =>
      h.sharing.requestManualShare(
        async () => ({
          ok: true,
          tabId: 1,
          payload: { video: localVideo, playback: null },
        }),
        () => null,
      );
    const initial = share();
    await nextTurn();
    const replacement = h.sharing.requestManualShare(
      async () => {
        await gate.promise;
        return mode === "failed"
          ? { ok: false, tabId: 2, payload: null, error: "failed read" }
          : {
              ok: true,
              tabId: 2,
              payload: { video: peerVideo, playback: null },
            };
      },
      () => null,
    );
    assert.equal((await initial).ok, false);
    await h.controller.handleServerMessage(creationReply);
    const roomCode = creationReply.payload.roomCode;
    const full = {
      ...baseline,
      roomCode,
      roomVersion: 1,
      sharedVideo: peerVideo,
      playback: { ...playbackDelta(1).payload.playback, url: peerVideo.url },
    };
    const arrival = performance.now();
    await h.controller.handleServerMessage({
      type: "room:state",
      payload: full,
    });
    await h.controller.handleServerMessage({
      type: "room:member-joined",
      payload: { roomCode, member: { id: "peer", name: "Guest" } },
    });
    assert.equal(room.session.view(connection).pendingCreateRoom, true, mode);
    assert.equal(room.session.saved().roomCode, null, mode);
    assert.equal(h.notifyContentMessages.length, 0, mode);
    assert.equal(h.sendToServerCalls.length, 1, mode);
    if (mode === "error")
      await h.controller.handleServerMessage({
        type: "error",
        payload: { code: "internal_error", message: "failed creation" },
      });
    if (mode === "timeout") advance(10_000);
    if (mode === "leave") await h.controller.requestLeaveRoom();
    const last = mode === "replaced" ? share() : replacement;
    advance(100);
    gate.resolve();
    await nextTurn();
    if (mode === "valid" || mode === "replaced") {
      const id = mode === "valid" ? 2 : 3;
      assert.equal(h.sendToServerCalls.length, 2, mode);
      assert.partialDeepStrictEqual(h.sendToServerCalls[1], {
        type: "video:share",
        payload: {
          shareRequestId: id,
          video: mode === "valid" ? peerVideo : localVideo,
        },
      });
      if (mode === "valid") {
        assert.equal(room.session.phase, "ready");
        assert.equal(h.arrivalMarks[0].atMs, arrival);
        assert.equal(room.session.cache?.members.length, 2);
      } else {
        assert.equal(room.session.phase, "awaiting-snapshot");
        await h.controller.handleServerMessage({
          type: "room:state",
          payload: { ...full, roomVersion: 2, sharedVideo: localVideo },
        });
        assert.equal(room.session.cache?.members.length, 2);
      }
      await h.controller.handleServerMessage({
        type: "video:share-result",
        payload: { shareRequestId: id, accepted: true },
      });
      assert.equal((await last).ok, true);
    } else {
      assert.equal((await replacement).ok, false, mode);
      assert.equal(room.session.phase, "idle", mode);
      assert.equal(h.sendToServerCalls.length, 1, mode);
    }
    h.roomRefresh.cancel();
    h.sharing.clearPendingLocalShare("test");
  }
});

test("an open during create persistence cannot issue the same create twice", async () => {
  const { promise, resolve } = pendingStorage();
  const h = createControllerHarness({
    persistState: (count) => (count === 1 ? promise : undefined),
  });
  const creating = h.controller.requestCreateRoom();
  await h.controller.requestCreateRoom();
  assert.equal(h.persistReasons.length, 1);
  h.runtimeState.connection.connected = true;
  h.controller.onSocketOpen();
  await h.controller.handleServerMessage(creationReply);
  resolve();
  await creating;
  assert.equal(h.sendToServerCalls.length, 1);
  assert.equal(h.runtimeState.room.session.phase, "awaiting-snapshot");
});

test("an unsent create survives a failed transport but a dispatched create cannot automatically repeat", async () => {
  const h = createControllerHarness();
  const { connection, room } = h.runtimeState;
  connection.socket = { readyState: WebSocket.CONNECTING } as WebSocket;
  await h.controller.requestCreateRoom();
  connection.connected = false;
  h.controller.onSocketClosed();
  assert.equal(room.session.phase, "create-pending");
  assert.equal(h.sendToServerCalls.length, 0);
  connection.socket = { readyState: WebSocket.OPEN } as WebSocket;
  connection.socketGeneration++;
  connection.connected = true;
  h.controller.onSocketOpen();
  h.controller.onSocketOpen();
  assert.equal(room.session.phase, "creating");
  assert.equal(h.sendToServerCalls.length, 1);
  connection.socketGeneration++;
  h.controller.onSocketOpen();
  await h.controller.handleServerMessage(creationReply);
  assert.equal(room.session.phase, "idle");
  assert.equal(h.sendToServerCalls.length, 1);
});

test("invalid membership is terminal both while rejoining and after acknowledgement", async (t) => {
  const advance = installMonotonicTimers(t);
  for (const accepted of [false, true]) {
    const h = rejoinStoredRoom();
    if (accepted) await h.controller.handleServerMessage(rejoined);
    await h.controller.handleServerMessage({
      type: "error",
      payload: { code: "member_token_invalid", message: "lost seat" },
    });
    advance(60_000);
    h.controller.onSocketOpen();
    assert.equal(h.runtimeState.room.session.phase, "idle");
    assert.equal(h.runtimeState.room.session.target, null);
    assert.equal(h.disconnectCalls, 1);
    assert.equal(h.retryConnectionCalls, 0);
    assert.equal(h.sendToServerCalls.length, 1);
  }
});

test("only an error for the live share can revoke the seat and it cannot release a refresh", async (t) => {
  const advance = installMonotonicTimers(t);
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  const h = deltaHarness({ realShares: true });
  const sharing = h.sharing.requestManualShare(
    async () => ({
      ok: true,
      tabId: 1,
      payload: { video: localVideo, playback: null },
    }),
    () => null,
  );
  await nextTurn();
  h.roomRefresh.deferUntilShareSettles();
  const invalid = (shareRequestId: number) =>
    h.controller.handleServerMessage({
      type: "error",
      payload: {
        code: "member_token_invalid",
        message: "lost seat",
        shareRequestId,
      },
    });
  await invalid(99);
  assert.ok(h.runtimeState.room.session.target);
  assert.equal(h.disconnectCalls, 0);
  await invalid(1);
  assert.equal((await sharing).ok, false);
  assert.equal(h.runtimeState.room.session.phase, "idle");
  advance(60_000);
  assert.equal(h.sendToServerCalls.length, 1);
  assert.equal(h.retryConnectionCalls, 0);
});

test("a fresh snapshot arriving during join persistence keeps its authority", async (t) => {
  const advance = installMonotonicTimers(t);
  const { promise, resolve } = pendingStorage();
  const h = createControllerHarness({
    persistState: (n) => (n === 1 ? promise : undefined),
  });
  const { connection, room } = h.runtimeState;
  connection.connected = true;
  seedSession(room.session, { phase: "recovering" });
  h.controller.onSocketOpen();
  const established = h.controller.handleServerMessage(rejoined);
  assert.equal(room.session.phase, "awaiting-snapshot");
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM01",
      members: [],
      playback: null,
      sharedVideo: null,
    },
  });
  resolve();
  await established;
  advance(60000);
  assert.equal(room.session.phase, "ready");
  assert.equal(h.sendToServerCalls.length, 1);
  assert.equal(h.notifyContentMessages.length, 1);
});

test("a queued manual share creates once and flushes only on the accepted membership", async (t) => {
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  const h = createControllerHarness({ realShares: true });
  const { room } = h.runtimeState;
  const share = () =>
    h.sharing.requestManualShare(
      async () => ({
        ok: true,
        tabId: 1,
        payload: { video: localVideo, playback: null },
      }),
      () => null,
    );
  const first = share();
  await nextTurn();
  const replacement = share();
  assert.equal((await first).ok, false);
  await nextTurn();
  assert.equal(room.session.phase, "creating");
  assert.equal(h.sendToServerCalls.length, 1);
  await h.controller.handleServerMessage(rejoined);
  assert.equal(h.sendToServerCalls.length, 1);
  await h.controller.handleServerMessage(creationReply);
  assert.equal(room.session.phase, "awaiting-snapshot");
  assert.partialDeepStrictEqual(h.sendToServerCalls, [
    { type: "room:create" },
    {
      type: "video:share",
      payload: { memberToken: "fresh", shareRequestId: 2 },
    },
  ]);
  await h.controller.handleServerMessage({
    type: "video:share-result",
    payload: { shareRequestId: 2, accepted: true },
  });
  assert.deepEqual(await replacement, { ok: true, outcome: "confirmed" });
  assert.equal(room.pendingSharedVideo, null);
  h.sharing.clearPendingLocalShare("test");
});

test("an expired share cancels only its own implicit creation and cannot revive via late work", async (t) => {
  const advance = installMonotonicTimers(t);
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  for (const stage of ["persisting", "sent"]) {
    const { promise, resolve } = pendingStorage();
    const h = createControllerHarness({
      realShares: true,
      persistState: (n) =>
        n === 1 && stage === "persisting" ? promise : undefined,
    });
    const result = h.sharing.requestManualShare(
      async () => ({
        ok: true,
        tabId: 1,
        payload: { video: localVideo, playback: null },
      }),
      () => null,
    );
    await nextTurn();
    assert.equal(
      h.runtimeState.room.session.phase,
      stage === "persisting" ? "create-pending" : "creating",
    );
    advance(10000);
    timers.runAll();
    assert.equal((await result).ok, false);
    resolve();
    await nextTurn();
    await h.controller.handleServerMessage(creationReply);
    assert.equal(h.runtimeState.room.session.phase, "idle");
    assert.equal(h.disconnectCalls, 1);
    assert.equal(h.sendToServerCalls.length, stage === "persisting" ? 0 : 1);
    assert.equal(h.runtimeState.room.pendingSharedVideo, null);
  }
});

test("room session controller sends create request with protocolVersion", async () => {
  const harness = createControllerHarness();
  harness.runtimeState.room.displayName = "Bob";

  await harness.controller.requestCreateRoom();

  assert.equal(harness.connectCalls, 1);
  assert.equal(harness.runtimeState.room.session.phase, "creating");
  assert.equal(harness.sendToServerCalls.length, 1);
  assert.deepEqual(harness.sendToServerCalls[0], {
    type: "room:create",
    payload: {
      displayName: "Bob",
      protocolVersion: PROTOCOL_VERSION,
    },
  });
});

test("room session controller clears stored room on unsupported_protocol_version error", async () => {
  const harness = createControllerHarness();
  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM-ST",
    joinToken: "join-token-st",
    memberToken: "member-token-st",
    memberId: "member-st",
  });
  setLocaleForTests("en-US");

  try {
    await harness.controller.handleServerMessage({
      type: "error",
      payload: {
        code: "unsupported_protocol_version",
        message: "Your extension version is too old.",
      },
    } satisfies ServerMessage);
  } finally {
    setLocaleForTests(null);
  }

  assert.equal(harness.runtimeState.room.session.saved().roomCode, null);
  assert.equal(harness.runtimeState.room.session.saved().joinToken, null);
  assert.equal(harness.runtimeState.room.session.saved().memberToken, null);
  assert.equal(harness.runtimeState.room.session.saved().memberId, null);
  assert.equal(harness.runtimeState.room.session.cache, null);
  assert.equal(
    harness.runtimeState.connection.lastError,
    "Your extension version is too old. Please update Bili-SyncPlay to the latest version.",
  );
});

test("room session controller sends join request after connect and normalizes pending room data", async () => {
  const harness = createControllerHarness();
  harness.runtimeState.room.displayName = "Alice";
  seedConnectedSession(harness.runtimeState);

  const result = harness.controller.requestJoinRoom(" room01 ", " token-1 ");
  await nextTurn();

  assert.equal(harness.connectCalls, 1);
  assert.equal(
    harness.runtimeState.room.session.pendingJoin?.roomCode,
    "ROOM01",
  );
  assert.equal(
    harness.runtimeState.room.session.pendingJoin?.joinToken,
    "token-1",
  );
  assert.equal(harness.runtimeState.room.session.phase, "joining");
  assert.equal(harness.sendToServerCalls.length, 1);
  assert.deepEqual(harness.sendToServerCalls[0], {
    type: "room:join",
    payload: {
      roomCode: "ROOM01",
      joinToken: "token-1",
      displayName: "Alice",
      protocolVersion: PROTOCOL_VERSION,
    },
  });
  assert.equal(harness.persistReasons.length, 1);
  assert.deepEqual(harness.roomLifecycleResets, [
    { action: "join-room", reason: "join room requested" },
  ]);
  await harness.controller.requestLeaveRoom();
  await result;
});

test("room session controller confirms pending local share and notifies content on matching room state", async () => {
  const harness = createControllerHarness();
  harness.runtimeState.share.pendingLocalShareUrl =
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
  harness.runtimeState.share.pendingLocalShareExpiresAt = Date.now() + 5_000;

  const nextRoomState: RoomState = {
    roomCode: "ROOM03",
    sharedVideo: {
      videoId: "BV1xx411c7mD",
      url: "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
      title: "Shared Video",
      sharedByMemberId: "member-3",
    },
    playback: null,
    members: [{ id: "member-3", name: "Alice" }],
  };

  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM03",
    roomState: null,
  });
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: nextRoomState,
  } satisfies ServerMessage);

  assert.deepEqual(harness.clearPendingLocalShareReasons, [
    "share confirmation received",
  ]);
  assert.equal(harness.runtimeState.room.session.saved().roomCode, "ROOM03");
  // Not identity: the payload's `playbackAgeMs` is stripped before the state is
  // stored, so what is stored is a copy of everything else.
  assert.deepEqual(harness.runtimeState.room.session.cache, nextRoomState);
  assert.equal(harness.ensureSharedVideoOpenCalls.length, 1);
  assert.equal(
    (
      harness.notifyContentMessages[0] as {
        type: string;
        payload: RoomState;
        shareToast: {
          title: string;
          videoUrl: string;
        } | null;
      }
    ).type,
    "background:apply-room-state",
  );
  assert.deepEqual(
    (
      harness.notifyContentMessages[0] as {
        payload: RoomState;
      }
    ).payload,
    nextRoomState,
  );
  assert.equal(
    (
      harness.notifyContentMessages[0] as {
        shareToast: {
          title: string;
          videoUrl: string;
        } | null;
      }
    ).shareToast?.title,
    "Shared Video",
  );
  assert.equal(
    (
      harness.notifyContentMessages[0] as {
        shareToast: {
          title: string;
          videoUrl: string;
        } | null;
      }
    ).shareToast?.videoUrl,
    "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
  );
  assert.equal(harness.notifyAllCalls, 1);
});

test("room session controller applies room member join and leave deltas", async () => {
  const harness = createControllerHarness();
  seedConnectedSession(harness.runtimeState, {
    roomState: {
      roomCode: "ROOM04",
      sharedVideo: null,
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  });

  await harness.controller.handleServerMessage({
    type: "room:member-joined",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.runtimeState.room.session.cache.members, [
    { id: "member-1", name: "Alice" },
    { id: "member-2", name: "Bob" },
  ]);
  assert.equal(harness.persistReasons.length, 1);
  assert.equal(harness.notifyContentMessages.length, 1);

  await harness.controller.handleServerMessage({
    type: "room:member-left",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.runtimeState.room.session.cache.members, [
    { id: "member-1", name: "Alice" },
  ]);
  assert.equal(harness.persistReasons.length, 2);
  assert.equal(harness.notifyContentMessages.length, 2);
});

test("room session controller replays member deltas received before bootstrap state", async () => {
  const harness = createControllerHarness();

  harness.runtimeState.connection.connected = true;
  harness.runtimeState.room.session.queueCreate("popup");
  harness.runtimeState.room.session.nextRequest(0, null);
  await harness.controller.handleServerMessage({
    type: "room:created",
    payload: {
      roomCode: "ROOM04",
      joinToken: "join-token-4",
      memberToken: "member-token-4",
      memberId: "member-1",
    },
  } satisfies ServerMessage);

  await harness.controller.handleServerMessage({
    type: "room:member-joined",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);
  await harness.controller.handleServerMessage({
    type: "room:member-left",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-1", name: "Alice" },
    },
  } satisfies ServerMessage);

  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM04",
      sharedVideo: null,
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.runtimeState.room.session.cache?.members, [
    { id: "member-2", name: "Bob" },
  ]);
  assert.equal(harness.persistReasons.length, 2);
  assert.equal(harness.notifyContentMessages.length, 1);
});

test("bootstrap timeout merges membership without sending cached playback or video", async () => {
  const harness = createControllerHarness({ bootstrapRoomStateTimeoutMs: 1 });
  seedConnectedSession(harness.runtimeState, {
    phase: "rejoining",
    roomState: {
      roomCode: "ROOM04",
      sharedVideo: {
        videoId: "BV1old",
        url: "https://www.bilibili.com/video/BV1old",
        title: "Old Video",
        sharedByMemberId: "member-1",
      },
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  });

  await harness.controller.handleServerMessage({
    type: "room:joined",
    payload: {
      roomCode: "ROOM04",
      memberToken: "member-token-1",
      memberId: "member-1",
    },
  } satisfies ServerMessage);
  await harness.controller.handleServerMessage({
    type: "room:member-joined",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  await new Promise((resolve) => globalThis.setTimeout(resolve, 10));

  assert.deepEqual(harness.runtimeState.room.session.cache?.members, [
    { id: "member-1", name: "Alice" },
    { id: "member-2", name: "Bob" },
  ]);
  assert.equal(
    harness.runtimeState.room.session.cache?.sharedVideo?.url,
    "https://www.bilibili.com/video/BV1old",
  );
  assert.equal(harness.persistReasons.length, 2);
  assert.equal(harness.notifyContentMessages.length, 0);

  await harness.controller.handleServerMessage({
    type: "room:member-left",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.runtimeState.room.session.cache?.members, [
    { id: "member-1", name: "Alice" },
  ]);
  assert.equal(harness.persistReasons.length, 3);
  assert.equal(harness.notifyContentMessages.length, 0);
  assert.equal(harness.compensateCalls.length, 0);
});

test("room session controller does not let timeout replay overwrite a late bootstrap state", async () => {
  let resolveTimeoutPersistStarted: (() => void) | null = null;
  let releaseTimeoutPersist: (() => void) | null = null;
  const timeoutPersistStarted = new Promise<void>((resolve) => {
    resolveTimeoutPersistStarted = resolve;
  });
  const timeoutPersistRelease = new Promise<void>((resolve) => {
    releaseTimeoutPersist = resolve;
  });
  const harness = createControllerHarness({
    bootstrapRoomStateTimeoutMs: 1,
    async persistState(callCount) {
      if (callCount === 2) {
        resolveTimeoutPersistStarted?.();
        await timeoutPersistRelease;
      }
    },
  });
  seedConnectedSession(harness.runtimeState, {
    phase: "rejoining",
    roomState: {
      roomCode: "ROOM04",
      sharedVideo: {
        videoId: "BV1old",
        url: "https://www.bilibili.com/video/BV1old",
        title: "Old Video",
        sharedByMemberId: "member-1",
      },
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  });

  await harness.controller.handleServerMessage({
    type: "room:joined",
    payload: {
      roomCode: "ROOM04",
      memberToken: "member-token-1",
      memberId: "member-1",
    },
  } satisfies ServerMessage);
  await harness.controller.handleServerMessage({
    type: "room:member-joined",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  await Promise.race([
    timeoutPersistStarted,
    new Promise((_, reject) =>
      globalThis.setTimeout(
        () => reject(new Error("Timed out waiting for timeout persist")),
        50,
      ),
    ),
  ]);
  const freshBootstrapState: RoomState = {
    roomCode: "ROOM04",
    sharedVideo: {
      videoId: "BV1new",
      url: "https://www.bilibili.com/video/BV1new",
      title: "New Video",
      sharedByMemberId: "member-3",
    },
    playback: null,
    members: [
      { id: "member-1", name: "Alice" },
      { id: "member-3", name: "Carol" },
    ],
  };

  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: freshBootstrapState,
  } satisfies ServerMessage);
  releaseTimeoutPersist?.();
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));

  assert.deepEqual(
    harness.runtimeState.room.session.cache,
    freshBootstrapState,
  );
  assert.equal(harness.notifyContentMessages.length, 1);
  assert.deepEqual(
    (
      harness.notifyContentMessages[0] as {
        payload: RoomState;
      }
    ).payload,
    freshBootstrapState,
  );
});

test("room session controller queues reconnect deltas until fresh bootstrap state", async () => {
  const harness = createControllerHarness();
  seedConnectedSession(harness.runtimeState, {
    phase: "rejoining",
    roomState: {
      roomCode: "ROOM04",
      sharedVideo: {
        videoId: "BV1old",
        url: "https://www.bilibili.com/video/BV1old",
        title: "Old Video",
        sharedByMemberId: "member-1",
      },
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  });

  await harness.controller.handleServerMessage({
    type: "room:joined",
    payload: {
      roomCode: "ROOM04",
      memberToken: "member-token-1",
      memberId: "member-1",
    },
  } satisfies ServerMessage);
  await harness.controller.handleServerMessage({
    type: "room:member-joined",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.runtimeState.room.session.cache.members, [
    { id: "member-1", name: "Alice" },
  ]);
  assert.equal(
    harness.runtimeState.room.session.cache.sharedVideo?.url,
    "https://www.bilibili.com/video/BV1old",
  );
  assert.equal(harness.persistReasons.length, 1);
  assert.equal(harness.notifyContentMessages.length, 0);

  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM04",
      sharedVideo: {
        videoId: "BV1new",
        url: "https://www.bilibili.com/video/BV1new",
        title: "New Video",
        sharedByMemberId: "member-2",
      },
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.runtimeState.room.session.cache?.members, [
    { id: "member-1", name: "Alice" },
    { id: "member-2", name: "Bob" },
  ]);
  assert.equal(
    harness.runtimeState.room.session.cache?.sharedVideo?.url,
    "https://www.bilibili.com/video/BV1new",
  );
  assert.equal(harness.persistReasons.length, 2);
  assert.equal(harness.notifyContentMessages.length, 1);
});

test("room session controller queues member deltas that arrive before room joined", async () => {
  const harness = createControllerHarness();
  seedConnectedSession(harness.runtimeState, {
    phase: "rejoining",
    roomState: {
      roomCode: "ROOM04",
      sharedVideo: {
        videoId: "BV1old",
        url: "https://www.bilibili.com/video/BV1old",
        title: "Old Video",
        sharedByMemberId: "member-1",
      },
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  });

  await harness.controller.handleServerMessage({
    type: "room:member-joined",
    payload: {
      roomCode: "ROOM04",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.runtimeState.room.session.cache.members, [
    { id: "member-1", name: "Alice" },
  ]);
  assert.equal(
    harness.runtimeState.room.session.cache.sharedVideo?.url,
    "https://www.bilibili.com/video/BV1old",
  );
  assert.equal(harness.persistReasons.length, 0);
  assert.equal(harness.notifyContentMessages.length, 0);

  await harness.controller.handleServerMessage({
    type: "room:joined",
    payload: {
      roomCode: "ROOM04",
      memberToken: "member-token-1",
      memberId: "member-1",
    },
  } satisfies ServerMessage);
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM04",
      sharedVideo: {
        videoId: "BV1new",
        url: "https://www.bilibili.com/video/BV1new",
        title: "New Video",
        sharedByMemberId: "member-2",
      },
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.runtimeState.room.session.cache?.members, [
    { id: "member-1", name: "Alice" },
    { id: "member-2", name: "Bob" },
  ]);
  assert.equal(
    harness.runtimeState.room.session.cache?.sharedVideo?.url,
    "https://www.bilibili.com/video/BV1new",
  );
  assert.equal(harness.persistReasons.length, 2);
  assert.equal(harness.notifyContentMessages.length, 1);
});

test("room session controller syncs display name after room creation completes", async () => {
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  harness.runtimeState.room.displayName = "Alice";

  harness.runtimeState.room.session.queueCreate("popup");
  harness.runtimeState.room.session.nextRequest(0, null);
  await harness.controller.handleServerMessage({
    type: "room:created",
    payload: {
      roomCode: "ROOM04",
      joinToken: "join-token-4",
      memberToken: "member-token-4",
      memberId: "member-4",
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.sendToServerCalls, [
    {
      type: "profile:update",
      payload: {
        memberToken: "member-token-4",
        displayName: "Alice",
      },
    },
  ]);
});

test("room session controller syncs display name after room join completes", async () => {
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  harness.runtimeState.room.displayName = "Alice";
  harness.runtimeState.room.session.queueJoin("ROOM05", "join-token-5");
  harness.runtimeState.room.session.nextRequest(0, null);
  await harness.controller.handleServerMessage({
    type: "room:joined",
    payload: {
      roomCode: "ROOM05",
      memberToken: "member-token-5",
      memberId: "member-5",
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.sendToServerCalls, [
    {
      type: "profile:update",
      payload: {
        memberToken: "member-token-5",
        displayName: "Alice",
      },
    },
  ]);
});

test("anchors an incoming room state on arrival, not after the work it triggers", async () => {
  // `handleRoomStateMessage` persists state and may open the shared video's tab
  // before the state is applied. The room keeps playing through that, so the
  // anchor has to be the arrival, or the receiver treats an already-stale
  // position as current and has to seek. Reported by Codex review on #210.
  let monotonicNow = 1_000;
  const harness = createControllerHarness({
    getMonotonicNow: () => monotonicNow,
    persistState: () => {
      monotonicNow += 300;
    },
    onEnsureSharedVideoOpen: () => {
      monotonicNow += 500;
    },
  });

  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM05",
    roomState: null,
  });
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM05",
      sharedVideo: null,
      playback: {
        actorId: "peer",
        seq: 1,
        url: "https://www.bilibili.com/video/BV1",
        playState: "playing",
        currentTime: 42,
        playbackRate: 1,
        serverTime: 1,
        updatedAt: 1,
      },
      members: [{ id: "member-1", name: "Alice" }],
    },
  } satisfies ServerMessage);

  assert.equal(harness.compensateCalls.length, 1);
  assert.equal(harness.compensateCalls[0]?.anchorAtMs, 1_000);
  // Paired with the snapshot this handler is responsible for.
  assert.equal(harness.compensateCalls[0]?.state.playback?.currentTime, 42);
  // Proof the stamp is not simply "now": the awaited work moved the clock on.
  assert.equal(monotonicNow, 1_800);
});

test("a snapshot the server reported as stale anchors before it arrived", async () => {
  // Joining a room mid-playback: the server hands over the last broadcast, which
  // was already one broadcast interval old. Anchoring at arrival would take that
  // position as current and start playback ~2.1s behind the room.
  const monotonicNow = 10_000;
  const harness = createControllerHarness({
    getMonotonicNow: () => monotonicNow,
  });

  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM12",
    roomState: null,
  });
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM12",
      sharedVideo: null,
      playback: {
        actorId: "peer",
        seq: 1,
        url: "https://www.bilibili.com/video/BV1",
        playState: "playing",
        currentTime: 42,
        playbackRate: 1,
        serverTime: 1,
        updatedAt: 1,
      },
      members: [{ id: "member-1", name: "Alice" }],
      playbackAgeMs: 2_100,
      relayElapsedMs: 0,
    },
  } satisfies ServerMessage);

  assert.equal(harness.arrivalMarks[0]?.atMs, 7_900);
  assert.equal(harness.arrivalMarks[0]?.roomCode, "ROOM12");
  assert.equal(harness.arrivalMarks[0]?.relayAnchorMs, -2100);
  assert.ok(
    !("relayElapsedMs" in (harness.runtimeState.room.session.cache ?? {})),
  );
  assert.ok(!("relayElapsedMs" in (harness.compensateCalls[0]?.state ?? {})));
  assert.equal(harness.compensateCalls[0]?.anchorAtMs, 7_900);
  // Never stored or forwarded: the age is only true at the instant it was sent,
  // and this state goes on to storage and to member-delta rewraps.
  assert.ok(
    !("playbackAgeMs" in (harness.runtimeState.room.session.cache ?? {})),
    "playbackAgeMs must not survive into the stored room state",
  );
  assert.ok(
    !(
      "playbackAgeMs" in
      ((
        harness.notifyContentMessages[0] as { payload: Record<string, unknown> }
      ).payload ?? {})
    ),
    "playbackAgeMs must not be forwarded to content scripts",
  );
});

test("a room state without a playback age anchors at arrival", async () => {
  // Backward compatibility with a server predating #212.
  const monotonicNow = 10_000;
  const harness = createControllerHarness({
    getMonotonicNow: () => monotonicNow,
  });

  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM13",
    roomState: null,
  });
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM13",
      sharedVideo: null,
      playback: {
        actorId: "peer",
        seq: 1,
        url: "https://www.bilibili.com/video/BV1",
        playState: "playing",
        currentTime: 42,
        playbackRate: 1,
        serverTime: 1,
        updatedAt: 1,
      },
      members: [{ id: "member-1", name: "Alice" }],
    },
  } satisfies ServerMessage);

  assert.equal(harness.arrivalMarks[0]?.atMs, 10_000);
  assert.equal(harness.compensateCalls[0]?.anchorAtMs, 10_000);
});

test("member deltas keep the anchor of the snapshot that arrived", async () => {
  // A membership change carries the playback snapshot we already hold, so it must
  // not restamp the anchor — that would drop however long the room has played.
  let monotonicNow = 5_000;
  const harness = createControllerHarness({
    getMonotonicNow: () => monotonicNow,
  });
  seedConnectedSession(harness.runtimeState, {
    roomState: {
      roomCode: "ROOM06",
      sharedVideo: null,
      playback: {
        actorId: "peer",
        seq: 1,
        url: "https://www.bilibili.com/video/BV1",
        playState: "playing",
        currentTime: 42,
        playbackRate: 1,
        serverTime: 1,
        updatedAt: 1,
      },
      members: [{ id: "member-1", name: "Alice" }],
    },
  });

  monotonicNow = 9_000;
  await harness.controller.handleServerMessage({
    type: "room:member-joined",
    payload: {
      roomCode: "ROOM06",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  assert.equal(harness.compensateCalls.length, 1);
  assert.equal(harness.compensateCalls[0]?.anchorAtMs, undefined);
});

test("drops a room state that a later one superseded while it awaited", async () => {
  // The content script's staleness check is per actor, so pushing an overtaken
  // snapshot from another member moves playback backwards rather than being
  // ignored. Reported by Codex review on #210.
  const laterSnapshot = {
    roomCode: "ROOM08",
    sharedVideo: null,
    playback: {
      actorId: "peer-b",
      seq: 3,
      url: "https://www.bilibili.com/video/BV1",
      playState: "playing" as const,
      currentTime: 99,
      playbackRate: 1,
      serverTime: 9_000,
      updatedAt: 9_000,
    },
    members: [{ id: "member-1", name: "Alice" }],
  } satisfies RoomState;

  const harness = createControllerHarness({
    onEnsureSharedVideoOpen: () => {
      harness.runtimeState.room.session.apply(laterSnapshot, "full", 0);
    },
  });

  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM08",
    roomState: null,
  });
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM08",
      sharedVideo: null,
      playback: {
        actorId: "peer-a",
        seq: 1,
        url: "https://www.bilibili.com/video/BV1",
        playState: "playing",
        currentTime: 42,
        playbackRate: 1,
        serverTime: 1_000,
        updatedAt: 1_000,
      },
      members: [{ id: "member-1", name: "Alice" }],
    },
  } satisfies ServerMessage);

  // Neither compensated (which would repoint the anchor) nor delivered.
  assert.deepEqual(harness.compensateCalls, []);
  assert.deepEqual(harness.notifyContentMessages, []);
  assert.ok(
    harness.logs.some((line) => line.includes("Dropped superseded room state")),
  );
});

test("marks the arrival before the state is observable or anything awaits", async () => {
  // From the moment the state is stored, a rehydrating content script can read it
  // and a member delta can rewrap it. Whichever compensates first must find the
  // arrival already recorded. Reported by Codex review on #210.
  let monotonicNow = 1_000;
  const harness = createControllerHarness({
    getMonotonicNow: () => monotonicNow,
    persistState: () => {
      monotonicNow += 300;
    },
  });

  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM09",
    roomState: null,
  });
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM09",
      sharedVideo: null,
      playback: {
        actorId: "peer",
        seq: 1,
        url: "https://www.bilibili.com/video/BV1",
        playState: "playing",
        currentTime: 42,
        playbackRate: 1,
        serverTime: 1_000,
        updatedAt: 1_000,
      },
      members: [{ id: "member-1", name: "Alice" }],
    },
  } satisfies ServerMessage);

  assert.equal(harness.arrivalMarks.length, 1);
  assert.equal(harness.arrivalMarks[0]?.atMs, 1_000);
  assert.equal(harness.arrivalMarks[0]?.currentTime, 42);
  // Before the first await, so before anything could observe the snapshot.
  assert.equal(harness.arrivalMarks[0]?.persistCallsSoFar, 0);
});

test("drops a member delta that a later room state superseded", async () => {
  // Mirror of the room-state path: this delta carries the *older* playback
  // snapshot, and a per-actor staleness check will not save the receiver from it.
  const laterSnapshot = {
    roomCode: "ROOM10",
    sharedVideo: null,
    playback: {
      actorId: "peer-b",
      seq: 5,
      url: "https://www.bilibili.com/video/BV1",
      playState: "playing" as const,
      currentTime: 99,
      playbackRate: 1,
      serverTime: 9_000,
      updatedAt: 9_000,
    },
    members: [{ id: "member-1", name: "Alice" }],
  } satisfies RoomState;

  const harness = createControllerHarness({
    persistState: (callCount) => {
      if (callCount === 1) {
        harness.runtimeState.room.session.apply(laterSnapshot, "full", 0);
      }
    },
  });
  seedConnectedSession(harness.runtimeState, {
    roomState: {
      roomCode: "ROOM10",
      sharedVideo: null,
      playback: {
        actorId: "peer-a",
        seq: 1,
        url: "https://www.bilibili.com/video/BV1",
        playState: "playing",
        currentTime: 42,
        playbackRate: 1,
        serverTime: 1_000,
        updatedAt: 1_000,
      },
      members: [{ id: "member-1", name: "Alice" }],
    },
  });

  await harness.controller.handleServerMessage({
    type: "room:member-joined",
    payload: {
      roomCode: "ROOM10",
      member: { id: "member-2", name: "Bob" },
    },
  } satisfies ServerMessage);

  assert.deepEqual(harness.compensateCalls, []);
  assert.deepEqual(harness.notifyContentMessages, []);
  assert.ok(
    harness.logs.some((line) =>
      line.includes("Dropped superseded member state"),
    ),
  );
});

test("takes the pending-share verdict from the share controller, not a wall-clock re-derivation", async () => {
  const pendingUrl = "https://www.bilibili.com/video/BVpending";
  const harness = createControllerHarness({
    // The share controller owns the marker and measures its deadline on a
    // monotonic clock, so it still reports the share as in flight.
    getActivePendingLocalShareUrl: () => pendingUrl,
  });
  harness.runtimeState.share.pendingLocalShareUrl = pendingUrl;
  // The wall-clock stamp says the opposite. It is the same field a second copy
  // of the liveness test would read, so re-deriving the verdict here instead of
  // asking the owner flips the answer.
  harness.runtimeState.share.pendingLocalShareExpiresAt = Date.now() - 60_000;

  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM11",
    roomState: null,
  });
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM11",
      sharedVideo: {
        videoId: "BVother",
        url: "https://www.bilibili.com/video/BVother",
        title: "Someone else's video",
        sharedByMemberId: "member-9",
      },
      playback: null,
      members: [{ id: "member-9", name: "Bob" }],
    },
  } satisfies ServerMessage);

  // Our own share is still in flight, so a room state showing a different video
  // is the pre-share snapshot and must not roll the room back onto it.
  assert.equal(harness.runtimeState.room.session.cache, null);
  assert.deepEqual(harness.ensureSharedVideoOpenCalls, []);
  assert.deepEqual(harness.notifyContentMessages, []);
  assert.ok(
    harness.logs.some((line) => line.startsWith("Ignored stale room state")),
  );
});

test("expires the pending share toast on the monotonic clock", async () => {
  let monotonic = 5_000;
  const harness = createControllerHarness({
    getMonotonicNow: () => monotonic,
  });
  const sharedVideo = {
    videoId: "BVtoast",
    url: "https://www.bilibili.com/video/BVtoast",
    title: "Toast Video",
    sharedByMemberId: "member-1",
  };

  // Creates the pending toast with an 8s TTL (`shareToastTtlMs` in the harness).
  seedConnectedSession(harness.runtimeState, {
    roomCode: "ROOM12",
    roomState: null,
  });
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM12",
      sharedVideo,
      playback: null,
      members: [{ id: "member-1", name: "Alice" }],
    },
  } satisfies ServerMessage);

  // A later state for the SAME shared video mints no new toast, so the pending
  // one is re-tested against its deadline. Still inside the TTL on the monotonic
  // clock, so it rides along again.
  monotonic = 9_000;
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM12",
      sharedVideo,
      playback: null,
      members: [
        { id: "member-1", name: "Alice" },
        { id: "member-2", name: "Bob" },
      ],
    },
  } satisfies ServerMessage);

  assert.ok(
    (harness.notifyContentMessages[1] as { shareToast: unknown }).shareToast,
  );

  // Past it: the toast must be dropped. The wall clock is never touched in this
  // test, so an implementation reading it would still call this fresh.
  monotonic = 20_000;
  await harness.controller.handleServerMessage({
    type: "room:state",
    payload: {
      roomCode: "ROOM12",
      sharedVideo,
      playback: null,
      members: [
        { id: "member-1", name: "Alice" },
        { id: "member-2", name: "Bob" },
        { id: "member-3", name: "Carol" },
      ],
    },
  } satisfies ServerMessage);

  assert.equal(
    (harness.notifyContentMessages[2] as { shareToast: unknown }).shareToast,
    null,
  );
  assert.equal(harness.runtimeState.share.pendingShareToast, null);
});

const deltaUrl = "https://www.bilibili.com/video/BV1xx411c7mD";
function playbackDelta(
  roomVersion: number,
): Extract<ServerMessage, { type: "room:playback-updated" }> {
  return {
    type: "room:playback-updated",
    payload: {
      roomCode: "ABC123",
      roomVersion,
      playbackAgeMs: 100,
      relayElapsedMs: 600,
      playback: {
        url: deltaUrl,
        currentTime: roomVersion,
        playState: "playing",
        playbackRate: 1,
        updatedAt: 1,
        serverTime: 1,
        actorId: "actor-" + roomVersion,
        seq: 1,
      },
    },
  };
}
function deltaHarness(options?: Parameters<typeof createControllerHarness>[0]) {
  const h = createControllerHarness(options);
  h.runtimeState.connection.socket = {
    readyState: WebSocket.OPEN,
  } as WebSocket;
  seedSession(h.runtimeState.room.session, {
    roomCode: "ABC123",
    memberToken: "my-token",
    roomState: null,
  });
  h.runtimeState.connection.connected = true;
  return h;
}
const baseline: RoomState = {
  roomCode: "ABC123",
  sharedVideo: { videoId: "BV1xx411c7mD", url: deltaUrl, title: "Video" },
  members: [{ id: "member", name: "Alice" }],
  playback: null,
};
test("playback delta preserves metadata, anchors before persistence and rejects older versions across actors", async () => {
  let now = 1000;
  const h = deltaHarness({ getMonotonicNow: () => now });
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: { ...baseline, roomVersion: 1 },
  });
  const delta = playbackDelta(2);
  await h.controller.handleServerMessage(delta);
  await h.controller.handleServerMessage(playbackDelta(1));
  await h.controller.handleServerMessage(delta);
  assert.deepEqual(h.runtimeState.room.session.cache, {
    ...baseline,
    playback: delta.payload.playback,
  });
  assert.equal(h.arrivalMarks.length, 2);
  assert.deepEqual(h.arrivalMarks[1], {
    roomCode: "ABC123",
    relayAnchorMs: 500,
    currentTime: 2,
    atMs: 900,
    persistCallsSoFar: 1,
  });
  assert.equal(h.compensateCalls[1].anchorAtMs, 900);
  assert.equal(h.sendToServerCalls.length, 0);
  now += 61000;
  await h.controller.handleServerMessage(playbackDelta(3));
  assert.equal(h.sendToServerCalls.length, 1);
});
test("playback delta requests one refresh for missing, stale or mismatched baselines", async () => {
  for (const mode of ["missing", "awaiting", "url", "room"]) {
    const h = deltaHarness();
    const state = mode === "missing" ? null : baseline;
    seedSession(h.runtimeState.room.session, {
      roomCode: "ABC123",
      memberToken: "my-token",
      roomState: state,
      phase: mode === "awaiting" ? "awaiting-snapshot" : undefined,
    });
    const m = playbackDelta(2);
    if (mode === "url") m.payload.playback.url += "?p=2";
    if (mode === "room") m.payload.roomCode = "OTHER1";
    await h.controller.handleServerMessage(m);
    await h.controller.handleServerMessage(m);
    assert.deepEqual(
      h.sendToServerCalls,
      mode === "room"
        ? []
        : [{ type: "sync:request", payload: { memberToken: "my-token" } }],
    );
    assert.equal(h.runtimeState.room.session.cache, state);
    assert.equal(h.arrivalMarks.length, 0);
  }
});
test("progress overtaking a remote seek delivers only the latest position and keeps the jump", async (t) => {
  t.after(installWindowStub().restore);
  const ui = createSyncHarness();
  ui.runtimeState.localMemberId = "local-member";
  ui.runtimeState.playbackPhase = "resolving";
  ui.setSharedVideo(baseline.sharedVideo);
  ui.setCurrentPlaybackVideo(baseline.sharedVideo);
  const video = createVideo({ duration: 100, currentTime: 22 });
  ui.setVideoElement(video);
  const h = deltaHarness({
    notifyContentScripts: async (read) => {
      const message = read();
      if (message?.type === "background:apply-room-state")
        await ui.controller.applyRoomState(message.payload);
    },
  });
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: {
      ...baseline,
      roomVersion: 1,
      playback: playbackDelta(22).payload.playback,
    },
  });
  ui.setNow(14000);
  video.currentTime = 26;
  // These arrive in the same server millisecond while the first persist awaits.
  const seek = playbackDelta(2);
  seek.payload.playback = {
    ...seek.payload.playback,
    currentTime: 5,
    seq: 5,
    syncIntent: "explicit-seek",
  };
  const tick = playbackDelta(3);
  tick.payload.playback = {
    ...seek.payload.playback,
    seq: 6,
    currentTime: 5.012,
    syncIntent: undefined,
  };
  await Promise.all([
    h.controller.handleServerMessage(seek),
    h.controller.handleServerMessage(tick),
  ]);
  assert.equal(h.compensateCalls.length, 2);
  assert.equal(video.currentTime, 5.012);
  assert.equal(ui.runtimeState.pendingPlaybackDrift, null);
  assert.equal(
    h.runtimeState.room.session.cache?.playback?.syncIntent,
    undefined,
  );
});

test("a superseded playback delta cannot deliver after awaiting persistence", async () => {
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = deltaHarness({
    persistState: (n) => (n === 2 ? blocked : undefined),
  });
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: { ...baseline, roomVersion: 1 },
  });
  const slow = h.controller.handleServerMessage(playbackDelta(2));
  await h.controller.handleServerMessage(playbackDelta(3));
  release();
  await slow;
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: { ...baseline, roomVersion: 2 },
  });
  assert.deepEqual(
    h.compensateCalls.map((c) => c.state.playback?.currentTime),
    [undefined, 3],
  );
  assert.equal(h.runtimeState.room.session.cache?.playback?.currentTime, 3);
});

test("a delayed full read cannot swallow a newer pause during baseline recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  for (const mode of ["missing", "awaiting", "url", "gap"]) {
    const h = deltaHarness({ getMonotonicNow: () => now });
    if (mode !== "missing") {
      await h.controller.handleServerMessage({
        type: "room:state",
        payload: {
          ...baseline,
          roomVersion: 0,
          sharedVideo: mode === "url" ? null : baseline.sharedVideo,
        },
      });
    }
    if (mode === "awaiting")
      seedSession(h.runtimeState.room.session, {
        roomCode: "ABC123",
        memberToken: "my-token",
        roomState: baseline,
        phase: "awaiting-snapshot",
      });
    const playing = playbackDelta(2),
      paused = playbackDelta(3);
    paused.payload.playback.playState = "paused";
    await h.controller.handleServerMessage(playing);
    await h.controller.handleServerMessage(paused);
    await h.controller.handleServerMessage({
      type: "room:state",
      payload: {
        ...baseline,
        roomVersion: 2,
        playback: playing.payload.playback,
      },
    });
    assert.equal(h.sendToServerCalls.length, 1);
    assert.notEqual(
      h.runtimeState.room.session.cache?.playback?.playState,
      "playing",
      mode,
    );
    now += 3000;
    t.mock.timers.tick(3000);
    assert.equal(h.sendToServerCalls.length, 2, mode);
    await h.controller.handleServerMessage({
      type: "room:state",
      payload: {
        ...baseline,
        roomVersion: 3,
        playback: paused.payload.playback,
      },
    });
    assert.equal(
      h.runtimeState.room.session.cache?.playback?.playState,
      "paused",
    );
    now += 6000;
    t.mock.timers.tick(6000);
    assert.equal(h.sendToServerCalls.length, 2);
  }
});
test("a queued playback refresh cannot outlive its baseline or connection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["fresh", "leave", "socket"]) {
    let now = 0;
    const h = deltaHarness({ getMonotonicNow: () => now });
    await h.controller.handleServerMessage(playbackDelta(2));
    await h.controller.handleServerMessage(playbackDelta(3));
    if (mode === "fresh")
      await h.controller.handleServerMessage({
        type: "room:state",
        payload: { ...baseline, roomVersion: 3 },
      });
    if (mode === "leave") await h.controller.clearCurrentRoomContext("test");
    if (mode === "socket") h.runtimeState.connection.socketGeneration++;
    now += 3000;
    t.mock.timers.tick(3000);
    assert.equal(h.sendToServerCalls.length, 1, mode);
  }
});

test("an unanswered final pause retries without another playback event", async (t) => {
  const advance = installMonotonicTimers(t);
  for (const unversioned of [false, true]) {
    const h = deltaHarness();
    const paused = playbackDelta(4);
    paused.payload.playback.playState = "paused";
    await h.controller.handleServerMessage(paused);
    // Once this socket has advertised a revision, an unversioned full state
    // cannot prove it includes the missing pause.
    if (unversioned)
      await h.controller.handleServerMessage({
        type: "room:state",
        payload: baseline,
      });
    assert.equal(h.runtimeState.room.session.cache, null);
    assert.equal(h.sendToServerCalls.length, 1);
    advance(3_000);
    assert.equal(h.sendToServerCalls.length, 2);
    await h.controller.handleServerMessage({
      type: "room:state",
      payload: {
        ...baseline,
        roomVersion: 4,
        playback: paused.payload.playback,
      },
    });
    assert.equal(
      h.runtimeState.room.session.cache?.playback?.playState,
      "paused",
    );
    advance(60_000);
    assert.equal(h.sendToServerCalls.length, 2);
  }
});

test("a rejoin missing its bootstrap refreshes with the new token even with cached state", async (t) => {
  const advance = installMonotonicTimers(t);
  const h = deltaHarness();
  h.runtimeState.room.session.apply(baseline, "full", 0);
  h.runtimeState.room.session.disconnected();
  h.controller.onSocketOpen();
  await h.controller.handleServerMessage({
    type: "room:joined",
    payload: { roomCode: "ABC123", memberId: "member", memberToken: "renewed" },
  });
  assert.equal(h.sendToServerCalls.length, 1);
  advance(3_000);
  assert.deepEqual(h.sendToServerCalls[1], {
    type: "sync:request",
    payload: { memberToken: "renewed" },
  });
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: baseline,
  });
  assert.equal(h.runtimeState.room.session.phase, "ready");
  advance(60_000);
  assert.equal(h.sendToServerCalls.length, 2);
});

test("an earlier full reply cannot satisfy a later tab after a missed push, including legacy servers", async (t) => {
  const advance = installMonotonicTimers(t);
  for (const version of [undefined, 1]) {
    const h = deltaHarness();
    h.roomRefresh.requestRead();
    h.roomRefresh.requestRead();
    // A repair arriving after a tab read must not weaken the queued read.
    if (version) await h.controller.handleServerMessage(playbackDelta(version));
    await h.controller.handleServerMessage({
      type: "room:state",
      payload: { ...baseline, roomVersion: version },
    });
    assert.equal(h.sendToServerCalls.length, 1);
    advance(3_000);
    assert.equal(h.sendToServerCalls.length, 2);
    await h.controller.handleServerMessage({
      type: "room:state",
      payload: {
        ...baseline,
        roomVersion: version ? 2 : undefined,
        sharedVideo: null,
      },
    });
    assert.equal(h.runtimeState.room.session.cache?.sharedVideo, null);
    advance(60_000);
    assert.equal(h.sendToServerCalls.length, 2);
  }
});

test("a refresh shares the existing error path and does not poll after a lost reply", async (t) => {
  const advance = installMonotonicTimers(t);
  const h = deltaHarness();
  h.roomRefresh.requestRead();
  await h.controller.handleServerMessage({
    type: "error",
    payload: { code: "rate_limited", message: "limited" },
  });
  assert.ok(h.runtimeState.connection.lastError);
  advance(3_000);
  assert.equal(h.sendToServerCalls.length, 2);
  assert.ok(h.runtimeState.connection.lastError);
  advance(60_000);
  assert.equal(h.sendToServerCalls.length, 2);
  // The late reply clears the connection error. A subsequent successful
  // single read needs no extra request.
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: baseline,
  });
  assert.equal(h.runtimeState.connection.lastError, null);
  h.roomRefresh.requestRead();
  assert.equal(h.sendToServerCalls.length, 3);
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: baseline,
  });
  advance(60_000);
  assert.equal(h.sendToServerCalls.length, 3);
});

test("a new room keeps the socket budget and rejects the previous room's late reply", async (t) => {
  const advance = installMonotonicTimers(t);
  const h = deltaHarness();
  h.roomRefresh.requestRead();
  h.roomRefresh.requestRead();
  await h.controller.clearCurrentRoomContext("switch");
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: baseline,
  });
  assert.equal(h.runtimeState.room.session.saved().roomCode, null);
  h.runtimeState.room.session.queueCreate("popup");
  h.runtimeState.room.session.nextRequest(0, null);
  await h.controller.handleServerMessage({
    type: "room:created",
    payload: {
      roomCode: "NEW123",
      joinToken: "join",
      memberId: "new",
      memberToken: "new-token",
    },
  });
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: baseline,
  });
  assert.equal(h.runtimeState.room.session.saved().roomCode, "NEW123");
  assert.equal(h.runtimeState.room.session.phase, "awaiting-snapshot");
  h.roomRefresh.requestRead();
  assert.equal(h.sendToServerCalls.length, 1);
  advance(3_000);
  assert.deepEqual(h.sendToServerCalls[1], {
    type: "sync:request",
    payload: { memberToken: "new-token" },
  });
  h.roomRefresh.requestRead();
  h.runtimeState.connection.socketGeneration++;
  h.roomRefresh.requestRead();
  assert.equal(
    h.sendToServerCalls.length,
    2,
    "replacement socket has no membership yet",
  );
  seedSession(h.runtimeState.room.session, {
    roomCode: "NEW123",
    memberToken: "new-token",
    socketGeneration: h.runtimeState.connection.socketGeneration,
    phase: "awaiting-snapshot",
  });
  h.roomRefresh.requestRead();
  assert.equal(h.sendToServerCalls.length, 3);
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: { ...baseline, roomCode: "NEW123" },
  });
  advance(60_000);
  assert.equal(h.sendToServerCalls.length, 3);
});

test("a delayed first read cannot consume the retry for an overlapping read", async (t) => {
  const advance = installMonotonicTimers(t);
  for (const bothReplied of [false, true]) {
    const h = deltaHarness();
    const old = {
      type: "room:state",
      payload: { ...baseline, roomVersion: 2 },
    } as const;
    const paused = playbackDelta(3);
    paused.payload.playback.playState = "paused";
    const latest = {
      type: "room:state",
      payload: {
        ...baseline,
        roomVersion: 3,
        playback: paused.payload.playback,
      },
    } as const;
    await h.controller.handleServerMessage(old);
    h.roomRefresh.requestRead();
    advance(500);
    h.roomRefresh.requestRead();
    advance(2500);
    assert.equal(h.sendToServerCalls.length, 2);
    advance(10);
    await h.controller.handleServerMessage(old);
    if (bothReplied) await h.controller.handleServerMessage(latest);
    advance(2990);
    assert.equal(h.sendToServerCalls.length, bothReplied ? 2 : 3);
    if (!bothReplied) await h.controller.handleServerMessage(latest);
    assert.equal(
      h.runtimeState.room.session.cache?.playback?.playState,
      "paused",
    );
    advance(60_000);
    assert.equal(h.sendToServerCalls.length, bothReplied ? 2 : 3);
  }
});

const localVideo = {
  videoId: "BV199W9zEEcH",
  url: "https://www.bilibili.com/video/BV199W9zEEcH",
  title: "B",
};
const peerVideo = {
  videoId: "BV1g3411i7pF",
  url: "https://www.bilibili.com/video/BV1g3411i7pF",
  title: "C",
};
const peerState = {
  type: "room:state",
  payload: { ...baseline, sharedVideo: peerVideo, roomVersion: 4 },
} as const;

test("an acknowledged queued share releases a suppressed newer snapshot after the marker expires", async (t) => {
  const advance = installMonotonicTimers(t);
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  const h = deltaHarness({ realShares: true });
  h.runtimeState.room.session.disconnected();
  h.controller.onSocketOpen();
  const pending = h.sharing.requestManualShare(
    async () => ({
      ok: true,
      tabId: 1,
      payload: { video: localVideo, playback: null },
    }),
    () => null,
  );
  await nextTurn();
  await h.controller.handleServerMessage({
    type: "room:joined",
    payload: {
      roomCode: "ABC123",
      memberId: "new",
      memberToken: "fresh",
      serverProtocolVersion: 8,
    },
  });
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: { ...baseline, roomVersion: 2 },
  });
  await h.controller.handleServerMessage({
    type: "video:share-result",
    payload: { shareRequestId: 1, accepted: true },
  });
  assert.deepEqual(await pending, { ok: true, outcome: "confirmed" });
  await h.controller.handleServerMessage(peerState);
  // A late snapshot for our own write must not discharge the newer C.
  await h.controller.handleServerMessage({
    type: "room:state",
    payload: { ...baseline, sharedVideo: localVideo, roomVersion: 3 },
  });
  assert.equal(h.runtimeState.room.session.phase, "awaiting-snapshot");
  for (let i = 0; i < 2; i++) {
    advance(3_000);
    await h.controller.handleServerMessage(peerState);
  }
  const before = h.sendToServerCalls.length;
  advance(4_000);
  timers.runAll();
  assert.deepEqual(h.sendToServerCalls[before], {
    type: "sync:request",
    payload: { memberToken: "fresh" },
  });
  await h.controller.handleServerMessage(peerState);
  assert.equal(h.runtimeState.room.session.phase, "ready");
  assert.equal(h.runtimeState.room.session.cache?.sharedVideo?.title, "C");
  advance(60_000);
  assert.equal(h.sendToServerCalls.length, before + 1);
});

test("a superseding share retains suppressed work until settled and never forwards it to a new socket", async (t) => {
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  for (const mode of ["rejected", "accepted", "superseded"]) {
    const h = deltaHarness({ realShares: true });
    h.sharing.onRoomEstablished();
    const start = () =>
      h.sharing.requestManualShare(
        async () => ({
          ok: true,
          tabId: 1,
          payload: { video: localVideo, playback: null },
        }),
        () => null,
      );
    const first = start();
    await nextTurn();
    await h.controller.handleServerMessage(peerState);
    const replacement = start();
    assert.equal((await first).ok, false);
    await nextTurn();
    assert.equal(h.sendToServerCalls.length, 2);
    if (mode === "accepted") {
      await h.controller.handleServerMessage({
        type: "room:state",
        payload: { ...baseline, roomVersion: 5, sharedVideo: localVideo },
      });
    }
    if (mode === "superseded") {
      h.runtimeState.connection.socketGeneration++;
      h.controller.onSocketClosed();
      h.sharing.clearPendingLocalShare("close");
    } else {
      await h.controller.handleServerMessage({
        type: "video:share-result",
        payload: { shareRequestId: 2, accepted: mode === "accepted" },
      });
    }
    assert.equal((await replacement).ok, mode === "accepted");
    assert.equal(h.sendToServerCalls.length, mode === "rejected" ? 3 : 2, mode);
  }
});
