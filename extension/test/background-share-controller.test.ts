import { seedSession } from "./room-session-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { createRoomRefreshController } from "../src/background/room-refresh-controller";
import { PROTOCOL_VERSION, type ClientMessage } from "@bili-syncplay/protocol";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";
import { createShareController } from "../src/background/share-controller";
import {
  installClockStubs,
  installFakeSelfTimers,
  installMonotonicTimers,
} from "./clock-stubs";

// Node < 22 has no global WebSocket; production `isSocketWritable` reads
// `WebSocket.OPEN`. Provide the readyState statics so these unit tests run on
// any Node (CI pins Node 22 via .nvmrc, where it is already present).
if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === "undefined") {
  (globalThis as { WebSocket?: unknown }).WebSocket = {
    CONNECTING: 0,
    OPEN: 1,
    CLOSING: 2,
    CLOSED: 3,
  };
}

function setSocketReadyState(
  runtimeState: ReturnType<typeof createBackgroundRuntimeState>,
  readyState: number,
): void {
  runtimeState.connection.socket = { readyState } as WebSocket;
}

function createControllerHarness() {
  const runtimeState = createBackgroundRuntimeState();
  // Default the connected-path tests to a writable socket. Production now gates
  // the "send now" branch on the live socket being OPEN, not just
  // `connection.connected`, so an online harness must expose an OPEN socket.
  setSocketReadyState(runtimeState, WebSocket.OPEN);
  const sendToServerCalls: ClientMessage[] = [];
  const rememberedSharedTabs: Array<{
    tabId?: number;
    videoUrl?: string | null;
  }> = [];
  let notifyAllCalls = 0;

  let seq = 100;
  const roomRefresh = createRoomRefreshController({
    connectionState: runtimeState.connection,
    roomSessionState: runtimeState.room,
    sendToServer: (message) => sendToServerCalls.push(message),
  });
  const controller = createShareController({
    onShareSettled: roomRefresh.onShareSettled,
    nextSeq: () => ++seq,
    connectionState: runtimeState.connection,
    roomSessionState: runtimeState.room,
    shareState: runtimeState.share,
    log: () => {},
    sendToServer: (message) => {
      sendToServerCalls.push(message);
    },
    connect: async () => {
      runtimeState.connection.connected = true;
    },
    cancelRoomForShare: (reason) =>
      runtimeState.room.session.cancelShareCreate(reason),
    createRoomForShare: async () => {
      const { session, displayName } = runtimeState.room;
      session.queueCreate("share");
      const request = session.nextRequest(
        runtimeState.connection.socketGeneration,
        displayName,
      );
      assert.ok(request);
      sendToServerCalls.push(request);
    },
    notifyAll: () => {
      notifyAllCalls += 1;
    },
    rememberSharedSourceTab: (tabId, videoUrl) => {
      rememberedSharedTabs.push({ tabId, videoUrl });
    },
  });

  return {
    runtimeState,
    roomRefresh,
    controller,
    sendToServerCalls,
    rememberedSharedTabs,
    get notifyAllCalls() {
      return notifyAllCalls;
    },
  };
}

test("background share controller uses the paused default when content omits a stale snapshot", async () => {
  const clock = installClockStubs({ wall: 123, monotonic: 1 });
  const selfHarness = installFakeSelfTimers();
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  seedSession(harness.runtimeState.room.session);

  try {
    const result = await harness.controller.queueOrSendSharedVideo(
      {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: null,
      },
      123,
    );

    assert.deepEqual(result, { ok: true });
    assert.deepEqual(harness.rememberedSharedTabs, [
      {
        tabId: 123,
        videoUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    ]);
    assert.deepEqual(harness.sendToServerCalls, [
      {
        type: "video:share",
        payload: {
          memberToken: "member-token-1",
          playback: {
            url: "https://www.bilibili.com/video/BV199W9zEEcH",
            currentTime: 0,
            playState: "paused",
            playbackRate: 1,
            actorId: "member-1",
            seq: 101,
            serverTime: 0,
            updatedAt: 123,
          },
          video: {
            videoId: "BV199W9zEEcH",
            url: "https://www.bilibili.com/video/BV199W9zEEcH",
            title: "New Video",
          },
        },
      },
    ]);
    assert.equal(harness.notifyAllCalls, 0);
  } finally {
    clock.restore();
    selfHarness.restore();
  }
});

test("background share controller distinguishes manual and auto pending local shares", async () => {
  const selfHarness = installFakeSelfTimers();
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  seedSession(harness.runtimeState.room.session);

  const video = {
    video: {
      videoId: "BV199W9zEEcH",
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
      title: "New Video",
    },
    playback: null,
  };

  try {
    // A manual share leaves a pending marker that blocks a chained auto-share.
    await harness.controller.queueOrSendSharedVideo(video, 123);
    assert.equal(harness.controller.hasActivePendingLocalShare(), true);
    assert.equal(harness.controller.hasActivePendingManualShare(), true);

    // An auto-share's own in-flight marker must NOT count as a manual share, so
    // the next chain step can advance past it.
    await harness.controller.queueOrSendSharedVideo(video, 123, true);
    assert.equal(harness.controller.hasActivePendingLocalShare(), true);
    assert.equal(harness.controller.hasActivePendingManualShare(), false);

    // Clearing the marker resets the auto flag too.
    harness.controller.clearPendingLocalShare("test");
    assert.equal(harness.controller.hasActivePendingLocalShare(), false);
    assert.equal(harness.controller.hasActivePendingManualShare(), false);
  } finally {
    selfHarness.restore();
  }
});

test("background share controller queues the share for reconnect when the socket is closing", async () => {
  const selfHarness = installFakeSelfTimers();
  const harness = createControllerHarness();
  // `connected` lags the socket: the close event has not dispatched yet, so the
  // background still believes it is online while the socket can no longer write.
  harness.runtimeState.connection.connected = true;
  setSocketReadyState(harness.runtimeState, WebSocket.CLOSING);
  seedSession(harness.runtimeState.room.session);

  try {
    const result = await harness.controller.queueOrSendSharedVideo(
      {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: null,
      },
      123,
    );

    assert.deepEqual(result, { ok: true });
    // The share must NOT be sent over the dying socket (it would be dropped
    // silently). It is queued for the reconnect flush instead.
    assert.deepEqual(harness.sendToServerCalls, []);
    assert.deepEqual(harness.runtimeState.room.pendingSharedVideo, {
      videoId: "BV199W9zEEcH",
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
      title: "New Video",
    });
    // The session is still valid: the member token is KEPT so the rejoin
    // re-attaches as the same member (clearing it would spawn a new memberId /
    // duplicate member). The reconnect flush re-sends the queued share.
    assert.equal(
      harness.runtimeState.room.session.target?.memberToken,
      "member-token-1",
    );
    // The CLOSING branch reconnects (the harness `connect` stub flips this true).
    assert.equal(harness.runtimeState.connection.connected, true);
  } finally {
    selfHarness.restore();
  }
});

test("background share controller keeps the member token for a second share during the reconnect window", async () => {
  const selfHarness = installFakeSelfTimers();
  const harness = createControllerHarness();
  // A previous CLOSING-window share already swapped in a CONNECTING replacement
  // socket, which clears `connected`. The session is still valid.
  harness.runtimeState.connection.connected = false;
  setSocketReadyState(harness.runtimeState, WebSocket.CONNECTING);
  seedSession(harness.runtimeState.room.session);
  harness.runtimeState.room.pendingSharedVideo = {
    videoId: "BVfirst",
    url: "https://www.bilibili.com/video/BVfirst",
    title: "First Video",
  };

  try {
    const result = await harness.controller.queueOrSendSharedVideo(
      {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: null,
      },
      123,
    );

    assert.deepEqual(result, { ok: true });
    // Not sent over the not-yet-OPEN socket; queued for the reconnect flush.
    assert.deepEqual(harness.sendToServerCalls, []);
    // The queued video is replaced with the latest share.
    assert.deepEqual(harness.runtimeState.room.pendingSharedVideo, {
      videoId: "BV199W9zEEcH",
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
      title: "New Video",
    });
    // The member token MUST survive (do not fall through to the offline branch
    // that nulls it, which would spawn a duplicate member on rejoin).
    assert.equal(
      harness.runtimeState.room.session.target?.memberToken,
      "member-token-1",
    );
  } finally {
    selfHarness.restore();
  }
});

test("background share controller sends only the latest queued share once rejoined", async () => {
  const clock = installClockStubs({ wall: 123, monotonic: 1 });
  const selfHarness = installFakeSelfTimers();
  const harness = createControllerHarness();
  // The replacement socket opened (connected + writable) but `room:joined` has
  // not returned yet, so a prior CLOSING-window share is still queued for the
  // pending rejoin flush.
  harness.runtimeState.connection.connected = true;
  setSocketReadyState(harness.runtimeState, WebSocket.OPEN);
  seedSession(harness.runtimeState.room.session, { phase: "rejoining" });
  harness.runtimeState.room.pendingSharedVideo = {
    videoId: "BVfirst",
    url: "https://www.bilibili.com/video/BVfirst",
    title: "First Video",
  };

  try {
    const result = await harness.controller.queueOrSendSharedVideo(
      {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: null,
      },
      123,
    );

    assert.deepEqual(result, { ok: true });
    assert.deepEqual(harness.sendToServerCalls, []);
    seedSession(harness.runtimeState.room.session, {
      phase: "awaiting-snapshot",
      serverProtocolVersion: 7,
    });
    harness.controller.onRoomEstablished();
    assert.deepEqual(harness.sendToServerCalls, [
      {
        type: "video:share",
        payload: {
          memberToken: "member-token-1",
          playback: {
            url: "https://www.bilibili.com/video/BV199W9zEEcH",
            currentTime: 0,
            playState: "paused",
            playbackRate: 1,
            actorId: "member-1",
            seq: 101,
            serverTime: 0,
            updatedAt: 123,
          },
          video: {
            videoId: "BV199W9zEEcH",
            url: "https://www.bilibili.com/video/BV199W9zEEcH",
            title: "New Video",
          },
        },
      },
    ]);
    assert.equal(harness.runtimeState.room.pendingSharedVideo, null);
  } finally {
    clock.restore();
    selfHarness.restore();
  }
});

test("background share controller keeps the member token in the error-before-close window", async () => {
  const selfHarness = installFakeSelfTimers();
  const harness = createControllerHarness();
  // The socket `error` handler flipped `connected` false, but the socket lingers
  // in CLOSING until its `close` event dispatches. A manual share here must keep
  // the member token instead of falling through to the offline branch.
  harness.runtimeState.connection.connected = false;
  setSocketReadyState(harness.runtimeState, WebSocket.CLOSING);
  seedSession(harness.runtimeState.room.session);

  try {
    const result = await harness.controller.queueOrSendSharedVideo(
      {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: null,
      },
      123,
    );

    assert.deepEqual(result, { ok: true });
    // Not written over the dying socket; queued for the reconnect flush.
    assert.deepEqual(harness.sendToServerCalls, []);
    assert.deepEqual(harness.runtimeState.room.pendingSharedVideo, {
      videoId: "BV199W9zEEcH",
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
      title: "New Video",
    });
    // The member token MUST survive so the rejoin re-attaches as the same member
    // (clearing it would surface a duplicate member with a new memberId).
    assert.equal(
      harness.runtimeState.room.session.target?.memberToken,
      "member-token-1",
    );
    // The reconnect was triggered (the harness `connect` stub flips this true).
    assert.equal(harness.runtimeState.connection.connected, true);
  } finally {
    selfHarness.restore();
  }
});

test("background share controller sends create request with protocolVersion when sharing outside a room", async () => {
  const selfHarness = installFakeSelfTimers();
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  harness.runtimeState.room.displayName = "Alice";

  try {
    const result = await harness.controller.queueOrSendSharedVideo(
      {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: null,
      },
      123,
    );

    assert.deepEqual(result, { ok: true });
    assert.deepEqual(harness.sendToServerCalls, [
      {
        type: "room:create",
        payload: {
          displayName: "Alice",
          protocolVersion: PROTOCOL_VERSION,
        },
      },
    ]);
    assert.equal(harness.runtimeState.room.session.phase, "creating");
  } finally {
    selfHarness.restore();
  }
});

test("background share controller reports missing member token without queuing a local share", async () => {
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  seedSession(harness.runtimeState.room.session, {
    phase: "recovering",
    memberToken: null,
  });

  const result = await harness.controller.queueOrSendSharedVideo(
    {
      video: {
        videoId: "BV199W9zEEcH",
        url: "https://www.bilibili.com/video/BV199W9zEEcH",
        title: "New Video",
      },
      playback: null,
    },
    123,
  );

  assert.deepEqual(result, {
    ok: false,
    error: "Member token is missing. Rejoin the room.",
  });
  assert.deepEqual(harness.rememberedSharedTabs, [
    {
      tabId: 123,
      videoUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
    },
  ]);
  assert.deepEqual(harness.sendToServerCalls, []);
  assert.equal(harness.runtimeState.share.pendingLocalShareUrl, null);
  assert.equal(harness.notifyAllCalls, 0);
});

const PENDING_SHARE_VIDEO = {
  video: {
    videoId: "BV199W9zEEcH",
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
    title: "New Video",
  },
  playback: null,
};

test("fresh shares of X, X, Y, X get distinct sequences, including without a player", async (t) => {
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  const { controller, runtimeState, sendToServerCalls } =
    createControllerHarness();
  runtimeState.connection.connected = true;
  const room = runtimeState.room;
  seedSession(room.session);
  const x = PENDING_SHARE_VIDEO.video;
  const y = { ...x, url: x.url + "?p=2" };
  for (const [index, video] of [x, x, y, x, x].entries()) {
    const playback =
      index === 4
        ? null
        : {
            url: video.url,
            currentTime: 12,
            playState: "paused" as const,
            playbackRate: 1,
            updatedAt: 123,
            serverTime: 0,
            actorId: "member-1",
            seq: 1,
          };
    runtimeState.connection.socketGeneration++;
    room.session.nextRequest(runtimeState.connection.socketGeneration, null);
    room.pendingSharedVideo = y;
    await controller.queueOrSendSharedVideo(
      { video, playback },
      (index % 2) + 1,
    );
    const queued = room.pendingSharedPlayback;
    assert.equal(queued?.seq, 101 + index);
    assert.equal(sendToServerCalls.length, index);
    seedSession(room.session, {
      socketGeneration: runtimeState.connection.socketGeneration,
      phase: "awaiting-snapshot",
      serverProtocolVersion: 7,
    });
    controller.onRoomEstablished();
    assert.equal(room.pendingSharedPlayback, null);
    assert.equal(sendToServerCalls.length, index + 1);
    assert.deepEqual(sendToServerCalls.at(-1), {
      type: "video:share",
      payload: {
        memberToken: room.session.target?.memberToken,
        video,
        playback: queued,
      },
    });
  }
});

test("background share controller expires a pending local share across a backward wall-clock step", async () => {
  // No clock is injected into the controller: this asserts which source its
  // DEFAULT reads, which an injected one would hide.
  const clock = installClockStubs({
    wall: 1_700_000_000_000,
    monotonic: 1_000,
  });
  const timers = installFakeSelfTimers();
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  seedSession(harness.runtimeState.room.session);

  try {
    await harness.controller.queueOrSendSharedVideo(PENDING_SHARE_VIDEO, 123);
    assert.equal(harness.controller.hasActivePendingLocalShare(), true);
    assert.equal(timers.pending().length, 1);

    // The full 10s confirmation window elapses...
    clock.clocks.monotonic += 10_001;
    // ...and an NTP correction steps the wall clock back a minute inside it.
    clock.clocks.wall -= 60_000;

    // The one-shot backstop fires on schedule (setTimeout is unaffected by the
    // step) and re-tests the deadline.
    timers.runAll();

    assert.equal(harness.runtimeState.share.pendingLocalShareUrl, null);
    assert.equal(harness.controller.hasActivePendingLocalShare(), false);
    // Nothing is left to have another go: the backstop does not re-arm, so a
    // marker this pass declines to clear is a marker that leaks for the rest of
    // the session, blocking every later auto-share.
    assert.deepEqual(timers.pending(), []);
  } finally {
    timers.restore();
    clock.restore();
  }
});

test("background share controller keeps a pending local share across a forward wall-clock step", async () => {
  const clock = installClockStubs({
    wall: 1_700_000_000_000,
    monotonic: 1_000,
  });
  const timers = installFakeSelfTimers();
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  seedSession(harness.runtimeState.room.session);

  try {
    await harness.controller.queueOrSendSharedVideo(PENDING_SHARE_VIDEO, 123);

    // The clock jumps a minute forward while barely any time has actually
    // passed. Expiring here would let the very next `room:state` — still the
    // pre-share snapshot — roll the room back off the video just shared.
    clock.clocks.wall += 60_000;
    clock.clocks.monotonic += 100;

    assert.equal(harness.controller.hasActivePendingLocalShare(), true);
    assert.equal(
      harness.controller.getActivePendingLocalShareUrl(),
      "https://www.bilibili.com/video/BV199W9zEEcH",
    );
  } finally {
    timers.restore();
    clock.restore();
  }
});

function setupManualShare(t: test.TestContext, version = PROTOCOL_VERSION) {
  const timers = installFakeSelfTimers();
  t.after(timers.restore);
  const harness = createControllerHarness();
  const { controller, runtimeState } = harness;
  runtimeState.connection.connected = true;
  seedSession(runtimeState.room.session, { serverProtocolVersion: version });
  controller.onRoomEstablished();
  const start = (tabId = 123) =>
    controller.requestManualShare(
      async () => ({
        ok: true,
        payload: PENDING_SHARE_VIDEO,
        tabId,
      }),
      () => null,
    );
  function requestId(index: number) {
    const message = harness.sendToServerCalls[index];
    assert.equal(message.type, "video:share");
    assert.ok(message.payload.shareRequestId);
    return message.payload.shareRequestId;
  }
  function reply(shareRequestId: number, accepted = true) {
    controller.handleShareReply({
      type: "video:share-result",
      payload: { shareRequestId, accepted },
    });
  }
  return { ...harness, start, timers, requestId, reply };
}

test("a manual share checks the confirmation again after the tab read before queueing", async (t) => {
  const h = setupManualShare(t);
  let ready = true;
  const result = h.controller.requestManualShare(
    async () => ({ ok: true, payload: PENDING_SHARE_VIDEO, tabId: 1 }),
    () => (ready ? null : "rejoining"),
  );
  ready = false;
  await Promise.resolve();
  assert.equal(h.sendToServerCalls.length, 0);
  assert.deepEqual(await result, { ok: false, error: "rejoining" });
  assert.equal(h.runtimeState.room.pendingSharedVideo, null);
});

test("only the latest manual write can confirm, even for the same URL without playback", async (t) => {
  const h = setupManualShare(t);
  const old = h.start();
  await Promise.resolve();
  const firstId = h.requestId(0);
  const current = h.start(456);
  assert.deepEqual(await old, {
    ok: false,
    error: "Replaced by a newer share request.",
    outcome: "unconfirmed",
  });
  const secondId = h.requestId(1);
  assert.partialDeepStrictEqual(h.sendToServerCalls, [
    { payload: { playback: { seq: 101 } } },
    { payload: { playback: { seq: 102 } } },
  ]);
  assert.notEqual(firstId, secondId);
  h.controller.confirmShareSnapshot();
  h.reply(firstId);
  assert.equal(
    h.controller.handleShareReply({
      type: "error",
      payload: {
        shareRequestId: firstId,
        code: "member_token_invalid",
        message: "old",
      },
    }),
    true,
  );
  h.controller.handleShareReply({
    type: "error",
    payload: { code: "rate_limited", message: "other operation" },
  });
  assert.equal(h.controller.hasActivePendingManualShare(), true);
  assert.deepEqual(h.rememberedSharedTabs, []);
  h.reply(secondId);
  assert.deepEqual(await current, { ok: true, outcome: "confirmed" });
  assert.deepEqual(h.rememberedSharedTabs, [
    { tabId: 456, videoUrl: PENDING_SHARE_VIDEO.video.url },
  ]);
  assert.equal(h.timers.pending().length, 0);
});

test("rate limiting and deduplication terminate the share without rebinding the source", async (t) => {
  const h = setupManualShare(t);
  const limited = h.start();
  await Promise.resolve();
  h.controller.handleShareReply({
    type: "error",
    payload: {
      shareRequestId: h.requestId(0),
      code: "rate_limited",
      message: "limited",
    },
  });
  assert.deepEqual(await limited, {
    ok: false,
    error: "Too many requests. Try again later.",
  });
  assert.equal(h.controller.hasActivePendingManualShare(), false);
  const ignored = h.start();
  await Promise.resolve();
  h.reply(h.requestId(1), false);
  assert.deepEqual(await ignored, {
    ok: false,
    error: "The server ignored this duplicate share request.",
  });
  assert.equal(h.timers.pending().length, 0);
  assert.deepEqual(h.rememberedSharedTabs, []);
});

test("only a flushed request on the rejoined socket can resolve an offline share", async (t) => {
  const h = setupManualShare(t);
  const { connection, room } = h.runtimeState;
  connection.connected = false;
  setSocketReadyState(h.runtimeState, WebSocket.CLOSING);
  const queued = h.start();
  await Promise.resolve();
  assert.equal(h.sendToServerCalls.length, 0);
  h.controller.confirmShareSnapshot();
  connection.socketGeneration++;
  room.session.nextRequest(connection.socketGeneration, null);
  setSocketReadyState(h.runtimeState, WebSocket.OPEN);
  const latest = h.start(456);
  assert.equal((await queued).ok, false);
  assert.equal(h.sendToServerCalls.length, 0);
  seedSession(room.session, {
    socketGeneration: connection.socketGeneration,
    phase: "awaiting-snapshot",
    memberToken: "new-member-token",
  });
  h.controller.onRoomEstablished();
  assert.partialDeepStrictEqual(h.sendToServerCalls, [
    {
      type: "video:share",
      payload: { memberToken: "new-member-token", playback: { seq: 102 } },
    },
  ]);
  assert.equal(room.pendingSharedVideo, null);
  assert.equal(
    h.runtimeState.share.pendingLocalShareGeneration,
    connection.socketGeneration,
  );
  const id = h.requestId(0);
  connection.socketGeneration++;
  h.reply(id);
  assert.equal(h.controller.hasActivePendingManualShare(), true);
  h.controller.clearPendingLocalShare(
    "socket closed before share confirmation",
  );
  assert.equal((await latest).ok, false);
  assert.equal(h.timers.pending().length, 0);
});

test("offline expiry drops the queue and a late receipt cannot beat a delayed timer", async (t) => {
  const clock = installClockStubs({ wall: 0, monotonic: 0 });
  t.after(clock.restore);
  const h = setupManualShare(t);
  setSocketReadyState(h.runtimeState, WebSocket.CLOSING);
  const queued = h.start();
  await Promise.resolve();
  clock.clocks.monotonic += 10001;
  h.timers.runAll();
  assert.equal((await queued).ok, false);
  setSocketReadyState(h.runtimeState, WebSocket.OPEN);
  h.controller.onRoomEstablished();
  assert.equal(h.sendToServerCalls.length, 0);
  const sent = h.start();
  await Promise.resolve();
  clock.clocks.monotonic += 10001;
  h.reply(h.requestId(0));
  assert.deepEqual(await sent, {
    ok: false,
    error: "Confirmation timed out. Check the room status.",
    outcome: "unconfirmed",
  });
  assert.equal(h.timers.pending().length, 0);
});

for (const action of ["create-room", "join-room", "leave-room"] as const) {
  test(
    action + " cancels both a delayed lookup and a queued manual share",
    async (t) => {
      const h = setupManualShare(t);
      const reading = h.start();
      h.controller.resetRoomLifecycleTransientState(action, action);
      assert.equal((await reading).ok, false);
      setSocketReadyState(h.runtimeState, WebSocket.CLOSING);
      const queued = h.start();
      await Promise.resolve();
      h.controller.resetRoomLifecycleTransientState(action, action);
      assert.equal((await queued).ok, false);
      assert.equal(h.runtimeState.room.pendingSharedVideo, null);
      assert.equal(h.runtimeState.share.pendingLocalShareGeneration, null);
      assert.equal(h.sendToServerCalls.length, 0);
      assert.equal(h.timers.pending().length, 0);
    },
  );
}

test("a legacy rejoin releases the button on send, without a receipt or a success claim", async (t) => {
  const h = setupManualShare(t);
  setSocketReadyState(h.runtimeState, WebSocket.CLOSING);
  const queued = h.start();
  await Promise.resolve();
  setSocketReadyState(h.runtimeState, WebSocket.OPEN);
  h.runtimeState.connection.socketGeneration++;
  seedSession(h.runtimeState.room.session, {
    socketGeneration: h.runtimeState.connection.socketGeneration,
    phase: "awaiting-snapshot",
    serverProtocolVersion: 7,
  });
  h.controller.onRoomEstablished();
  assert.deepEqual(await queued, { ok: true, outcome: "sent" });
  assert.equal(h.sendToServerCalls.length, 1);
  const frame = h.sendToServerCalls[0];
  assert.equal(frame.type, "video:share");
  assert.equal("shareRequestId" in frame.payload, false);
  assert.partialDeepStrictEqual(h.sendToServerCalls, [
    {
      type: "video:share",
      payload: {
        memberToken: "member-token-1",
        playback: { seq: 101, playState: "paused", currentTime: 0 },
        video: PENDING_SHARE_VIDEO.video,
      },
    },
  ]);
  h.controller.confirmShareSnapshot();
  assert.equal(h.timers.pending().length, 0);
});

test("a newer share uses the outstanding room creation exactly once", async (t) => {
  const h = setupManualShare(t);
  const { room } = h.runtimeState;
  room.session.clear();
  const first = h.start();
  await new Promise((resolve) => setImmediate(resolve));
  const second = h.start(456);
  assert.equal((await first).ok, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.sendToServerCalls.length, 1);
  assert.equal(h.sendToServerCalls[0].type, "room:create");
  assert.ok(
    room.session.accept(
      {
        type: "room:created",
        payload: {
          roomCode: "ROOM02",
          joinToken: "join",
          memberId: "new",
          memberToken: "new-member-token",
          serverProtocolVersion: 8,
        },
      },
      h.runtimeState.connection.socketGeneration,
      true,
    ),
  );
  h.controller.onRoomEstablished();
  h.reply(h.requestId(1));
  assert.deepEqual(await second, { ok: true, outcome: "confirmed" });
});

test("rejection while waiting for a suppressed rejoin snapshot requests fresh state", async (t) => {
  const h = setupManualShare(t);
  seedSession(h.runtimeState.room.session, { phase: "awaiting-snapshot" });
  const pending = h.start();
  await Promise.resolve();
  h.controller.handleShareReply({
    type: "error",
    payload: {
      shareRequestId: h.requestId(0),
      code: "rate_limited",
      message: "limited",
    },
  });
  assert.equal((await pending).ok, false);
  assert.equal(h.controller.hasActivePendingLocalShare(), false);
  assert.deepEqual(h.sendToServerCalls[1], {
    type: "sync:request",
    payload: { memberToken: "member-token-1" },
  });
});

test("a rejected share uses the same refresh budget as tab hydration", async (t) => {
  const advance = installMonotonicTimers(t);
  const h = setupManualShare(t);
  seedSession(h.runtimeState.room.session, { phase: "awaiting-snapshot" });
  h.roomRefresh.requestRead();
  const pending = h.start();
  await Promise.resolve();
  h.controller.handleShareReply({
    type: "error",
    payload: {
      shareRequestId: h.requestId(1),
      code: "rate_limited",
      message: "limited",
    },
  });
  assert.equal((await pending).ok, false);
  assert.ok(h.runtimeState.connection.lastError);
  assert.equal(h.sendToServerCalls.length, 2);
  advance(3000);
  assert.deepEqual(h.sendToServerCalls[2], {
    type: "sync:request",
    payload: { memberToken: "member-token-1" },
  });
});

test("a committed manual share still guards chained autoplay until the matching snapshot", async (t) => {
  const h = setupManualShare(t);
  const pending = h.start();
  await Promise.resolve();
  h.reply(h.requestId(0));
  assert.deepEqual(await pending, { ok: true, outcome: "confirmed" });
  assert.equal(
    h.controller.getActivePendingLocalShareUrl(),
    PENDING_SHARE_VIDEO.video.url,
  );
  assert.equal(h.controller.hasActivePendingManualShare(), true);
  assert.equal(h.timers.pending().length, 1);
  h.controller.confirmShareSnapshot();
  assert.equal(h.controller.hasActivePendingManualShare(), false);
  assert.equal(h.timers.pending().length, 0);
});

test("expiry after a committed write only retires the snapshot guard", async (t) => {
  const clock = installClockStubs({ wall: 0, monotonic: 0 });
  t.after(clock.restore);
  const h = setupManualShare(t);
  const pending = h.start();
  await Promise.resolve();
  h.reply(h.requestId(0));
  assert.deepEqual(await pending, { ok: true, outcome: "confirmed" });
  assert.equal(h.controller.hasActivePendingManualShare(), true);
  clock.clocks.monotonic += 10001;
  h.timers.runAll();
  assert.equal(h.controller.hasActivePendingManualShare(), false);
  assert.equal(h.runtimeState.connection.lastError, null);
});
