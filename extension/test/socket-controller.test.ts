import { seedSession } from "./room-session-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import type { SharedVideo } from "@bili-syncplay/protocol";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";
import { createOutgoingMessageController } from "../src/background/outgoing-message-controller";
import { createSocketController } from "../src/background/socket-controller";
import { createServerUrlController } from "../src/background/server-url-controller";
import { setLocaleForTests, t } from "../src/shared/i18n";
import { installClockStubs } from "./clock-stubs";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  url: string;
  closeCalls = 0;
  private readonly listeners = new Map<string, (event: unknown) => void>();

  constructor(url: string) {
    this.url = url;
    createdSockets.push(this);
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    this.listeners.set(type, handler);
  }

  emit(type: string, event: unknown): void {
    this.listeners.get(type)?.(event);
  }

  send(): void {}
  close(): void {
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSING;
  }
}

let createdSockets: FakeWebSocket[] = [];

// Controls the stubbed global `fetch` used by the connection-check probe. When
// `blockFetch` is true the probe's fetch hangs until `releaseFetch()` is called,
// letting a test interleave an admin close while the probe is mid-await.
let blockFetch = false;
let releaseFetch: (() => void) | null = null;
// When set, the connection-check fetch resolves with this instead of the
// default ok/websocketAllowed response (e.g. a reverse proxy's 502).
let fetchResponseOverride: {
  ok: boolean;
  status: number;
  json?: () => Promise<unknown>;
} | null = null;
// When true the healthcheck fetch rejects, as a fetch to a host that refuses
// the connection does.
let healthcheckFails = false;

function installGlobals(): { restore: () => void } {
  const original = {
    WebSocket: (globalThis as Record<string, unknown>).WebSocket,
    chrome: (globalThis as Record<string, unknown>).chrome,
    self: (globalThis as Record<string, unknown>).self,
    fetch: (globalThis as Record<string, unknown>).fetch,
  };
  createdSockets = [];
  blockFetch = false;
  releaseFetch = null;
  fetchResponseOverride = null;
  healthcheckFails = false;
  Object.assign(globalThis, {
    WebSocket: FakeWebSocket,
    chrome: { runtime: { getURL: () => "chrome-extension://test/" } },
    self: { setTimeout, clearTimeout },
    fetch: (url: string) => {
      if (healthcheckFails && url.includes("/healthz")) {
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      const result = fetchResponseOverride ?? {
        ok: true,
        json: async () => ({ data: { websocketAllowed: true } }),
      };
      if (blockFetch) {
        return new Promise((resolve) => {
          releaseFetch = () => resolve(result);
        });
      }
      return Promise.resolve(result);
    },
  });
  return {
    restore() {
      Object.assign(globalThis, original);
    },
  };
}

function createHarness(
  options: { withProbeFetch?: boolean; withHealthcheck?: boolean } = {},
) {
  const serverMessages: Array<{ type: string; sourceServerUrl: string }> = [];
  const runtimeState = createBackgroundRuntimeState();
  runtimeState.connection.serverUrl = "ws://localhost:9999";
  seedSession(runtimeState.room.session, {
    phase: "recovering",
    joinToken: "join",
    memberToken: "member",
  });
  const clearPendingLocalShareReasons: string[] = [];
  const sessionResets: string[] = [];
  let closes = 0;

  const controller = createSocketController({
    connectionState: runtimeState.connection,
    roomSessionState: runtimeState.room,
    log: () => {},
    logInvalidServerUrl: () => {},
    logConnectionProbeFailure: () => {},
    notifyAll: () => {},
    stopClockSyncTimer: () => {},
    syncClock: () => {},
    startClockSyncTimer: () => {},
    clearPendingLocalShare: (reason) => {
      clearPendingLocalShareReasons.push(reason);
    },
    getPendingLocalShareGeneration: () =>
      runtimeState.share.pendingLocalShareGeneration,
    handleServerMessage: async (message, sourceServerUrl) => {
      serverMessages.push({ type: message.type, sourceServerUrl });
    },
    // Returning null skips the connection-check / healthcheck fetches so the
    // probe goes straight to opening the (faked) socket. Opt into the
    // connection-check fetch to exercise the in-flight probe-abort window.
    buildConnectionCheckUrl: () =>
      options.withProbeFetch
        ? "https://localhost:9999/api/connection-check"
        : null,
    buildHealthcheckUrl: () =>
      options.withHealthcheck ? "https://localhost:9999/healthz" : null,
    onOpen: () => {},
    onSocketClosed: () => {
      closes++;
    },
    onSessionReset: (reason) => {
      sessionResets.push(reason);
    },
  });

  return {
    runtimeState,
    controller,
    clearPendingLocalShareReasons,
    sessionResets,
    get closes() {
      return closes;
    },
    serverMessages,
  };
}

const sampleVideo: SharedVideo = {
  videoId: "BV199W9zEEcH",
  url: "https://www.bilibili.com/video/BV199W9zEEcH",
  title: "New Video",
};

function closeEvent(reason = "") {
  return { code: 1006, reason, wasClean: false };
}

/** The close frame the server sends on graceful shutdown (`server/src/app.ts`). */
function shutdownCloseEvent() {
  return { code: 1001, reason: "server_shutting_down", wasClean: true };
}

/** Connects, opens, then closes the live socket with `event`. */
async function connectThenClose(
  harness: ReturnType<typeof createHarness>,
  event: { code: number; reason: string; wasClean: boolean },
): Promise<void> {
  await harness.controller.connect();
  const socket = createdSockets[createdSockets.length - 1];
  socket.emit("open", {});
  socket.readyState = FakeWebSocket.CLOSED;
  socket.emit("close", event);
}

test("a socket used for another request cannot deliver late errors, joins or closes into its replacement", async () => {
  const globals = installGlobals();
  try {
    const h = createHarness();
    const outgoing = createOutgoingMessageController({
      connectionState: h.runtimeState.connection,
      connect: h.controller.connect,
      log: () => {},
      shouldLogOutgoingMessage: () => false,
      normalizeUrl: () => null,
    });
    await h.controller.connect();
    const old = createdSockets[0];
    old.readyState = FakeWebSocket.OPEN;
    outgoing.sendToServer({
      type: "sync:ping",
      payload: { clientSendTime: 0 },
    });
    assert.ok(outgoing.canReuseSocketForJoin());
    outgoing.sendToServer({ type: "room:create", payload: {} });
    assert.equal(outgoing.canReuseSocketForJoin(), false);
    old.close();
    await h.controller.connect();
    assert.equal(outgoing.canReuseSocketForJoin(), false);
    createdSockets[1].readyState = FakeWebSocket.OPEN;
    assert.ok(outgoing.canReuseSocketForJoin());
    const data = JSON.stringify({
      type: "error",
      payload: { code: "rate_limited", message: "old create" },
    });
    old.emit("message", { data });
    old.emit("message", {
      data: JSON.stringify({
        type: "room:joined",
        payload: {
          roomCode: "ROOM01",
          memberId: "member",
          memberToken: "token",
        },
      }),
    });
    old.emit("close", closeEvent());
    assert.equal(h.serverMessages.length, 0);
    assert.equal(h.closes, 0);
    createdSockets[1].emit("message", { data });
    assert.equal(h.serverMessages.length, 1);
    h.runtimeState.room.session.clear();
    createdSockets[1].emit("close", closeEvent());
    assert.equal(h.closes, 1);
  } finally {
    globals.restore();
  }
});

test("socket close keeps the pending local share marker while a share is queued for re-flush", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const socket = createdSockets[0];
    harness.runtimeState.connection.connected = true;
    // The share was queued (offline/CLOSING branch) and will be re-flushed on
    // reconnect, so the confirmation marker must survive this close.
    harness.runtimeState.room.pendingSharedVideo = sampleVideo;

    socket.emit("close", closeEvent());

    assert.deepEqual(harness.clearPendingLocalShareReasons, []);
    assert.equal(harness.runtimeState.connection.connected, false);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("socket close clears the pending local share marker when no share is queued", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const socket = createdSockets[0];
    harness.runtimeState.connection.connected = true;
    // Nothing queued to re-flush: the in-flight share is lost, so the marker
    // must be cleared to let fresh room state apply.
    harness.runtimeState.room.pendingSharedVideo = null;

    socket.emit("close", closeEvent());

    assert.deepEqual(harness.clearPendingLocalShareReasons, [
      "socket closed before share confirmation",
    ]);
    assert.equal(harness.runtimeState.connection.connected, false);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("socket close still applies an admin session reset even with a queued share", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const socket = createdSockets[0];
    harness.runtimeState.connection.connected = true;
    harness.runtimeState.room.pendingSharedVideo = sampleVideo;

    socket.emit("close", closeEvent("Admin kicked member"));

    // The admin reset must take effect regardless of the queued share / marker
    // handling, so the client honours the kick instead of silently rejoining.
    assert.deepEqual(harness.sessionResets, [t("adminRemovedFromRoom")]);
    // The live socket reference is torn down (it is the closing socket itself,
    // so no extra close() is needed).
    assert.equal(harness.runtimeState.connection.socket, null);
    assert.equal(socket.closeCalls, 0);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("socket controller ignores the close of a superseded socket", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const firstSocket = createdSockets[0];
    // The first socket is dying; a replacement connection is opened (mirrors the
    // CLOSING-window share / clock-sync calling `connect()`).
    firstSocket.readyState = FakeWebSocket.CLOSING;
    await harness.controller.connect();
    const secondSocket = createdSockets[1];
    assert.notEqual(secondSocket, firstSocket);
    assert.equal(harness.runtimeState.connection.socket, secondSocket);

    harness.runtimeState.connection.connected = true;
    // A share is still queued for re-flush on the replacement's rejoin
    // (`pendingSharedVideo` non-null). A late close on the old socket must not
    // touch the live state nor drop the marker the new connection will reconfirm.
    harness.runtimeState.room.pendingSharedVideo = sampleVideo;

    firstSocket.emit("close", closeEvent());

    assert.deepEqual(harness.clearPendingLocalShareReasons, []);
    assert.equal(harness.runtimeState.connection.connected, true);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("a superseded socket close clears a marker with nothing left to re-flush", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const firstSocket = createdSockets[0];
    firstSocket.readyState = FakeWebSocket.CLOSING;
    await harness.controller.connect();
    const secondSocket = createdSockets[1];
    assert.equal(harness.runtimeState.connection.socket, secondSocket);

    harness.runtimeState.connection.connected = true;
    // The marker this socket (generation 1) created has nothing left to
    // re-flush: either it was a direct send, or the queued share was already
    // flushed on this socket (`pendingSharedVideo` nulled) before it was
    // superseded. Nothing will reconfirm it, so it must be cleared rather than
    // suppress the post-reconnect room state until timeout.
    harness.runtimeState.room.pendingSharedVideo = null;
    harness.runtimeState.share.pendingLocalShareGeneration = 1;

    firstSocket.emit("close", closeEvent());

    assert.deepEqual(harness.clearPendingLocalShareReasons, [
      "superseded socket closed before share confirmation",
    ]);
    // The live replacement connection is untouched.
    assert.equal(harness.runtimeState.connection.connected, true);
    assert.equal(harness.runtimeState.connection.socket, secondSocket);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("a superseded socket close keeps a direct-send marker owned by a newer connection", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const firstSocket = createdSockets[0];
    firstSocket.readyState = FakeWebSocket.CLOSING;
    await harness.controller.connect();
    const secondSocket = createdSockets[1];
    assert.equal(harness.runtimeState.connection.socket, secondSocket);

    harness.runtimeState.connection.connected = true;
    // The user sent a fresh direct share on the NEW connection (generation 2)
    // after the old socket was superseded. The old socket's late close must NOT
    // clear that newer marker even though nothing is queued to re-flush.
    harness.runtimeState.room.pendingSharedVideo = null;
    harness.runtimeState.share.pendingLocalShareGeneration = 2;

    firstSocket.emit("close", closeEvent());

    assert.deepEqual(harness.clearPendingLocalShareReasons, []);
    assert.equal(harness.runtimeState.connection.socket, secondSocket);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("an aborted in-flight probe is not reused by a later connect", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness({ withProbeFetch: true });

    await harness.controller.connect();
    const firstSocket = createdSockets[0];
    harness.runtimeState.connection.connected = true;
    firstSocket.readyState = FakeWebSocket.CLOSING;

    // A CLOSING-window reconnect parks on its hanging connection-check fetch.
    blockFetch = true;
    const doomed = harness.controller.connect();
    const parkedRelease = releaseFetch;

    // An admin kick aborts that probe and must also null `connectProbe` so it is
    // not reused.
    firstSocket.emit("close", closeEvent("Admin kicked member"));
    assert.equal(harness.runtimeState.connection.connectProbe, null);

    // A fresh connect must open a new socket instead of awaiting the doomed
    // probe (which would never open a connection).
    blockFetch = false;
    await harness.controller.connect();
    assert.equal(createdSockets.length, 2);
    assert.equal(harness.runtimeState.connection.socket, createdSockets[1]);

    // Releasing the doomed probe must not clobber the fresh probe's bookkeeping.
    parkedRelease?.();
    await doomed;
    assert.equal(harness.runtimeState.connection.socket, createdSockets[1]);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("session replacement stops the displaced client but cannot retire its own successor", async () => {
  const globals = installGlobals();
  try {
    const replacement = {
      code: 1000,
      wasClean: true,
      reason: "Session replaced",
    };
    const displaced = createHarness();
    await connectThenClose(displaced, replacement);
    assert.deepEqual(displaced.sessionResets, [t("sessionReplaced")]);
    assert.equal(displaced.runtimeState.connection.reconnectTimer, null);
    const current = createHarness();
    await current.controller.connect();
    const old = createdSockets.at(-1)!;
    old.readyState = FakeWebSocket.CLOSING;
    await current.controller.connect();
    const live = createdSockets.at(-1)!;
    old.emit("close", replacement);
    assert.equal(live.closeCalls, 0);
    assert.deepEqual(current.sessionResets, []);
  } finally {
    globals.restore();
  }
});

test("socket controller still applies an admin reset from a superseded socket", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const firstSocket = createdSockets[0];
    firstSocket.readyState = FakeWebSocket.CLOSING;
    await harness.controller.connect();
    const secondSocket = createdSockets[1];

    // An admin kick on the old connection must still tear down the session even
    // though the socket has been superseded, so the kicked user cannot rejoin.
    firstSocket.emit("close", closeEvent("Admin disconnected session"));

    assert.deepEqual(harness.sessionResets, [t("adminDisconnectedSession")]);
    // The live replacement socket must be closed (otherwise it lingers as a
    // ghost connection that already rejoined), and the ref nulled so its own
    // close is treated as superseded and never reconnects.
    assert.equal(secondSocket.closeCalls, 1);
    assert.equal(firstSocket.closeCalls, 0);
    assert.equal(harness.runtimeState.connection.socket, null);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("a CLOSING-window reconnect clears the stale connected flag for the CONNECTING replacement", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const firstSocket = createdSockets[0];
    // The old connection was online; its socket is now CLOSING but the close
    // event has not dispatched, so `connected` still reads the stale true.
    harness.runtimeState.connection.connected = true;
    firstSocket.readyState = FakeWebSocket.CLOSING;

    await harness.controller.connect();
    const secondSocket = createdSockets[1];

    assert.notEqual(secondSocket, firstSocket);
    assert.equal(harness.runtimeState.connection.socket, secondSocket);
    // The replacement is only CONNECTING; until its `open` fires the connection
    // is not writable. `connected` must be cleared so requestCreateRoom /
    // requestJoinRoom (which gate on `connected` after `await connect()`) do not
    // hand room:create / room:join to a non-OPEN socket that drops them.
    assert.equal(secondSocket.readyState, FakeWebSocket.CONNECTING);
    assert.equal(harness.runtimeState.connection.connected, false);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("a socket error after open reports a dropped connection instead of a handshake rejection", async () => {
  const globals = installGlobals();
  setLocaleForTests("zh-CN");
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();

    await harness.controller.connect();
    const socket = createdSockets[0];
    socket.emit("open", {});
    assert.equal(harness.runtimeState.connection.connected, true);

    // The server restarts and kills the established connection: error fires
    // before close. This is not a handshake failure, so the message must not
    // point at ALLOWED_ORIGINS / proxy configuration.
    socket.emit("error", {});

    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionLostReconnecting"),
    );
  } finally {
    setLocaleForTests(null);
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("a socket error before open without a reachable healthcheck reports unreachable", async () => {
  const globals = installGlobals();
  setLocaleForTests("zh-CN");
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    // No probe URLs: `healthcheckReachable` stays false, so a handshake that
    // never opened must surface as plain unreachable.
    harness = createHarness();

    await harness.controller.connect();
    const socket = createdSockets[0];
    socket.emit("error", {});

    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionServerUnreachable"),
    );
  } finally {
    setLocaleForTests(null);
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("a 5xx connection-check response is treated as unreachable instead of probing further", async () => {
  const globals = installGlobals();
  setLocaleForTests("zh-CN");
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness({ withProbeFetch: true });
    // A reverse proxy answers 502 while the backend restarts. The probe must
    // stop here (the no-cors healthcheck would count the opaque 502 as
    // reachable) and schedule a retry instead of opening a doomed socket.
    fetchResponseOverride = { ok: false, status: 502 };

    await harness.controller.connect();

    assert.equal(createdSockets.length, 0);
    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionServerUnreachable"),
    );
    assert.notEqual(harness.runtimeState.connection.reconnectTimer, null);
  } finally {
    setLocaleForTests(null);
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("an admin reset aborts an in-flight reconnect probe instead of opening a ghost socket", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness({ withProbeFetch: true });

    // First connect: the connection-check fetch resolves immediately and opens
    // the live socket.
    await harness.controller.connect();
    const firstSocket = createdSockets[0];
    harness.runtimeState.connection.connected = true;
    firstSocket.readyState = FakeWebSocket.CLOSING;

    // A CLOSING-window reconnect starts but its connection-check fetch now hangs,
    // so the probe is parked before it can create the replacement socket.
    blockFetch = true;
    const probe = harness.controller.connect();

    // The admin kick lands on the old socket while the probe is still awaiting.
    firstSocket.emit("close", closeEvent("Admin kicked member"));

    // Releasing the fetch lets the probe resume; it must detect the abort and
    // bail out rather than open a room-less ghost connection.
    releaseFetch?.();
    await probe;

    assert.deepEqual(harness.sessionResets, [t("adminRemovedFromRoom")]);
    // No replacement socket was created, and the live ref stays torn down so the
    // admin reason is not cleared by a stray `open`.
    assert.equal(createdSockets.length, 1);
    assert.equal(harness.runtimeState.connection.socket, null);
    assert.equal(harness.runtimeState.connection.connected, false);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("rejected rejoins retain backoff across opens, popup reads and late socket events", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const globals = installGlobals();
  t.after(globals.restore);
  const h = createHarness();
  const { room, connection } = h.runtimeState;
  await h.controller.connect();
  for (const [attempt, delay] of [1000, 2000, 4000].entries()) {
    const socket = createdSockets[attempt];
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit("open", {});
    assert.equal(connection.reconnectAttempt, attempt);
    h.controller.retryConnection();
    assert.equal(socket.closeCalls, 1);
    assert.equal(connection.connected, false);
    assert.equal(connection.socket, null);
    assert.equal(room.session.target?.memberToken, "member");
    socket.emit("message", {
      data: JSON.stringify({
        type: "room:joined",
        payload: { roomCode: "ROOM01", memberId: "old", memberToken: "old" },
      }),
    });
    socket.emit("close", closeEvent());
    assert.deepEqual(h.serverMessages, []);
    assert.equal(h.closes, 0);
    t.mock.timers.tick(delay - 1);
    await Promise.all(Array.from({ length: 8 }, () => h.controller.connect()));
    assert.equal(createdSockets.length, attempt + 1);
    t.mock.timers.tick(1);
    await Promise.resolve();
    assert.equal(createdSockets.length, attempt + 2);
  }
  h.controller.resetReconnectState();
  assert.equal(connection.reconnectAttempt, 0);
});

test("switching servers retires the previous rejoin, backoff or probe before profile persistence", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const phase of ["backoff", "probe", "open"] as const) {
    const globals = installGlobals();
    try {
      const h = createHarness({ withProbeFetch: phase === "probe" });
      const { connection, room, share } = h.runtimeState;
      blockFetch = phase === "probe";
      const before = h.controller.connect();
      if (!blockFetch) {
        await before;
        createdSockets[0].emit("open", {});
        if (phase === "backoff") h.controller.retryConnection();
      }
      let release!: () => void;
      const saved = new Promise<void>((resolve) => {
        release = resolve;
      });
      let cancelled = 0;
      const controller = createServerUrlController({
        connectionState: connection,
        roomSessionState: room,
        shareState: share,
        persistProfileState: () => saved,
        clearCurrentRoomContext: async () =>
          assert.fail("same endpoint upgrade lost membership"),
        notifyAll: () => {},
        connect: h.controller.connect,
        resetReconnectState: h.controller.resetReconnectState,
        onSocketClosed: () => {
          cancelled++;
        },
        stopClockSyncTimer: () => {},
        clearPendingLocalShare: () => {},
        log: () => {},
        logInvalidServerUrl: () => {},
      });
      const change = controller.updateServerUrl("wss://localhost:9998");
      assert.equal(connection.socket, null);
      assert.equal(connection.connectProbe, null);
      assert.equal(connection.reconnectTimer, null);
      assert.equal(cancelled, 1);
      const old = createdSockets[0];
      old?.emit("message", {
        data: JSON.stringify({
          type: "error",
          payload: { code: "room_full", message: "late" },
        }),
      });
      blockFetch = false;
      releaseFetch?.();
      await before;
      t.mock.timers.tick(10_000);
      assert.equal(createdSockets.length, phase === "probe" ? 0 : 1);
      release();
      await change;
      const current = createdSockets.at(-1)!;
      assert.equal(current.url, "wss://localhost:9998");
      old?.emit("close", closeEvent("Admin closed room"));
      assert.equal(current.closeCalls, 0);
      assert.equal(room.session.target?.memberToken, "member");
      assert.deepEqual(h.serverMessages, []);
      assert.deepEqual(h.sessionResets, []);
    } finally {
      globals.restore();
    }
  }
});

test("counts down the reconnect retry on the monotonic clock", () => {
  const globals = installGlobals();
  // No clock injected: this asserts which source the default reads.
  const clock = installClockStubs({
    wall: 1_700_000_000_000,
    monotonic: 1_000,
  });
  let harness: ReturnType<typeof createHarness> | undefined;

  try {
    harness = createHarness();
    harness.controller.scheduleReconnect();

    const armedDelayMs = harness.controller.getRetryInMs();
    assert.equal(armedDelayMs, 1_000);

    // A forward wall-clock correction must not shorten the countdown: the
    // `setTimeout` it is narrating has not moved, so the popup would claim a
    // retry that has not happened.
    clock.clocks.wall += 60_000;
    assert.equal(harness.controller.getRetryInMs(), 1_000);

    // Time actually passing does shorten it.
    clock.clocks.monotonic += 400;
    assert.equal(harness.controller.getRetryInMs(), 600);

    // ...and a backward correction must not stretch it back out.
    clock.clocks.wall -= 120_000;
    assert.equal(harness.controller.getRetryInMs(), 600);
  } finally {
    harness?.controller.clearReconnectTimer();
    clock.restore();
    globals.restore();
  }
});

test("a graceful-shutdown close reports a server restart immediately", async () => {
  const globals = installGlobals();
  setLocaleForTests("zh-CN");
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();
    await connectThenClose(harness, shutdownCloseEvent());

    assert.equal(harness.runtimeState.connection.connected, false);
    assert.equal(harness.runtimeState.connection.serverRestarting, true);
    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionServerRestarting"),
    );
    // Still reconnects: the restart message replaces the wording, not the retry.
    assert.notEqual(harness.runtimeState.connection.reconnectTimer, null);
  } finally {
    setLocaleForTests(null);
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("reconnect attempts that fail during a restart keep reporting the restart", async () => {
  const globals = installGlobals();
  setLocaleForTests("zh-CN");
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness({ withProbeFetch: true });
    await connectThenClose(harness, shutdownCloseEvent());
    harness.controller.clearReconnectTimer();

    // The proxy answers 502 while the backend is down.
    fetchResponseOverride = { ok: false, status: 502 };
    await harness.controller.connect();
    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionServerRestarting"),
    );
    harness.controller.clearReconnectTimer();

    // The proxy is back but the backend is not: the probe passes, the
    // WebSocket upgrade fails before open.
    fetchResponseOverride = null;
    await harness.controller.connect();
    createdSockets[createdSockets.length - 1].emit("error", {});
    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionServerRestarting"),
    );
  } finally {
    setLocaleForTests(null);
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("a restart never masks an authoritative origin rejection", async () => {
  const globals = installGlobals();
  setLocaleForTests("zh-CN");
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness({ withProbeFetch: true });
    await connectThenClose(harness, shutdownCloseEvent());
    harness.controller.clearReconnectTimer();

    // The server came back and refused the origin: that is a configuration
    // problem to report as such, not the restart still in progress.
    fetchResponseOverride = {
      ok: true,
      status: 200,
      json: async () => ({
        data: { websocketAllowed: false, reason: "origin_not_allowed" },
      }),
    };
    await harness.controller.connect();
    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionOriginRejected", {
        extensionOrigin: "chrome-extension://test",
      }),
    );
  } finally {
    setLocaleForTests(null);
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("reconnecting ends the restart: later failures report plain unreachable", async () => {
  const globals = installGlobals();
  setLocaleForTests("zh-CN");
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness({ withProbeFetch: true });
    await connectThenClose(harness, shutdownCloseEvent());
    harness.controller.clearReconnectTimer();

    await harness.controller.connect();
    const reconnected = createdSockets[createdSockets.length - 1];
    reconnected.emit("open", {});
    assert.equal(harness.runtimeState.connection.serverRestarting, false);
    assert.equal(harness.runtimeState.connection.lastError, null);

    // An ordinary drop afterwards is not the old restart.
    reconnected.readyState = FakeWebSocket.CLOSED;
    reconnected.emit("close", closeEvent());
    harness.controller.clearReconnectTimer();
    fetchResponseOverride = { ok: false, status: 502 };
    await harness.controller.connect();
    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionServerUnreachable"),
    );
  } finally {
    setLocaleForTests(null);
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("resetting the reconnect state ends the restart", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();
    await connectThenClose(harness, shutdownCloseEvent());
    assert.equal(harness.runtimeState.connection.serverRestarting, true);

    // Leave / create / join / server URL change all go through this reset; a
    // fresh session must not inherit the previous server's restart.
    harness.controller.resetReconnectState();
    assert.equal(harness.runtimeState.connection.serverRestarting, false);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("only the graceful-shutdown close frame counts as a restart", async () => {
  const cases = [
    { code: 1006, reason: "", wasClean: false },
    { code: 1001, reason: "", wasClean: true },
    { code: 1000, reason: "server_shutting_down", wasClean: true },
  ];
  for (const event of cases) {
    const globals = installGlobals();
    let harness: ReturnType<typeof createHarness> | undefined;
    try {
      harness = createHarness();
      await connectThenClose(harness, event);
      assert.equal(
        harness.runtimeState.connection.serverRestarting,
        false,
        JSON.stringify(event),
      );
      assert.equal(
        harness.runtimeState.connection.lastError,
        null,
        JSON.stringify(event),
      );
    } finally {
      harness?.controller.clearReconnectTimer();
      globals.restore();
    }
  }
});

test("an unreachable healthcheck during a restart reports the restart", async () => {
  const globals = installGlobals();
  setLocaleForTests("zh-CN");
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness({ withHealthcheck: true });
    await connectThenClose(harness, shutdownCloseEvent());
    harness.controller.clearReconnectTimer();

    // Nothing answers on the host at all while it restarts.
    healthcheckFails = true;
    await harness.controller.connect();
    assert.equal(createdSockets.length, 1);
    assert.equal(
      harness.runtimeState.connection.lastError,
      t("connectionServerRestarting"),
    );
  } finally {
    setLocaleForTests(null);
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});

test("a server message names the server its socket was opened for, not the one configured now", async () => {
  const globals = installGlobals();
  let harness: ReturnType<typeof createHarness> | undefined;
  try {
    harness = createHarness();
    await harness.controller.connect();
    const socket = createdSockets[0];
    socket.emit("open", {});
    // A server change updates the configuration before the old socket closes.
    harness.runtimeState.connection.serverUrl = "ws://other.example:1";

    socket.emit("message", {
      data: JSON.stringify({
        type: "server:announcement",
        payload: { announcement: null },
      }),
    });

    assert.deepEqual(harness.serverMessages, [
      { type: "server:announcement", sourceServerUrl: "ws://localhost:9999" },
    ]);
  } finally {
    harness?.controller.clearReconnectTimer();
    globals.restore();
  }
});
