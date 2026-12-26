import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL_VERSION } from "@bili-syncplay/protocol";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";
import { createShareController } from "../src/background/share-controller";
import { installClockStubs, installFakeSelfTimers } from "./clock-stubs";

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

function installSelfStub() {
  const originalSelf = globalThis.self;
  Object.assign(globalThis, {
    self: {
      setTimeout,
      clearTimeout,
    },
  });

  return {
    restore() {
      Object.assign(globalThis, { self: originalSelf });
    },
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
  const sendToServerCalls: Array<unknown> = [];
  const rememberedSharedTabs: Array<{
    tabId?: number;
    videoUrl?: string | null;
  }> = [];
  let notifyAllCalls = 0;

  let seq = 100;
  const controller = createShareController({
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
    persistState: async () => {},
    notifyAll: () => {
      notifyAllCalls += 1;
    },
    rememberSharedSourceTab: (tabId, videoUrl) => {
      rememberedSharedTabs.push({ tabId, videoUrl });
    },
  });

  return {
    runtimeState,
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
  const selfHarness = installSelfStub();
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = "member-token-1";
  harness.runtimeState.room.memberId = "member-1";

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
  const selfHarness = installSelfStub();
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = "member-token-1";
  harness.runtimeState.room.memberId = "member-1";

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
  const selfHarness = installSelfStub();
  const harness = createControllerHarness();
  // `connected` lags the socket: the close event has not dispatched yet, so the
  // background still believes it is online while the socket can no longer write.
  harness.runtimeState.connection.connected = true;
  setSocketReadyState(harness.runtimeState, WebSocket.CLOSING);
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = "member-token-1";
  harness.runtimeState.room.memberId = "member-1";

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
    assert.equal(harness.runtimeState.room.memberToken, "member-token-1");
    // The CLOSING branch reconnects (the harness `connect` stub flips this true).
    assert.equal(harness.runtimeState.connection.connected, true);
  } finally {
    selfHarness.restore();
  }
});

test("background share controller keeps the member token for a second share during the reconnect window", async () => {
  const selfHarness = installSelfStub();
  const harness = createControllerHarness();
  // A previous CLOSING-window share already swapped in a CONNECTING replacement
  // socket, which clears `connected`. The session is still valid.
  harness.runtimeState.connection.connected = false;
  setSocketReadyState(harness.runtimeState, WebSocket.CONNECTING);
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = "member-token-1";
  harness.runtimeState.room.memberId = "member-1";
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
    assert.equal(harness.runtimeState.room.memberToken, "member-token-1");
  } finally {
    selfHarness.restore();
  }
});

test("background share controller replaces a still-queued share when direct-sending a newer one", async () => {
  const clock = installClockStubs({ wall: 123, monotonic: 1 });
  const selfHarness = installSelfStub();
  const harness = createControllerHarness();
  // The replacement socket opened (connected + writable) but `room:joined` has
  // not returned yet, so a prior CLOSING-window share is still queued for the
  // pending rejoin flush.
  harness.runtimeState.connection.connected = true;
  setSocketReadyState(harness.runtimeState, WebSocket.OPEN);
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = "member-token-1";
  harness.runtimeState.room.memberId = "member-1";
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
    // The newer video is sent directly over the OPEN socket.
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
    // The stale queued share MUST be replaced with the latest one; otherwise the
    // post-rejoin flush would re-send the old video and roll back this share.
    assert.deepEqual(harness.runtimeState.room.pendingSharedVideo, {
      videoId: "BV199W9zEEcH",
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
      title: "New Video",
    });
  } finally {
    clock.restore();
    selfHarness.restore();
  }
});

test("background share controller keeps the member token in the error-before-close window", async () => {
  const selfHarness = installSelfStub();
  const harness = createControllerHarness();
  // The socket `error` handler flipped `connected` false, but the socket lingers
  // in CLOSING until its `close` event dispatches. A manual share here must keep
  // the member token instead of falling through to the offline branch.
  harness.runtimeState.connection.connected = false;
  setSocketReadyState(harness.runtimeState, WebSocket.CLOSING);
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = "member-token-1";
  harness.runtimeState.room.memberId = "member-1";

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
    assert.equal(harness.runtimeState.room.memberToken, "member-token-1");
    // The reconnect was triggered (the harness `connect` stub flips this true).
    assert.equal(harness.runtimeState.connection.connected, true);
  } finally {
    selfHarness.restore();
  }
});

test("background share controller sends create request with protocolVersion when sharing outside a room", async () => {
  const selfHarness = installSelfStub();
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
    assert.equal(harness.runtimeState.room.pendingCreateRoom, false);
  } finally {
    selfHarness.restore();
  }
});

test("background share controller reports missing member token without queuing a local share", async () => {
  const harness = createControllerHarness();
  harness.runtimeState.connection.connected = true;
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = null;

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
  room.roomCode = "ROOM01";
  room.memberId = "member-1";
  room.memberToken = "member-token-1";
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
    room.pendingSharedVideo = y;
    await controller.queueOrSendSharedVideo(
      { video, playback },
      (index % 2) + 1,
    );
    assert.equal(room.pendingSharedPlayback?.seq, 101 + index);
    assert.deepEqual(sendToServerCalls.at(-1), {
      type: "video:share",
      payload: {
        memberToken: room.memberToken,
        video,
        playback: room.pendingSharedPlayback,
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
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = "member-token-1";
  harness.runtimeState.room.memberId = "member-1";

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
  harness.runtimeState.room.roomCode = "ROOM01";
  harness.runtimeState.room.memberToken = "member-token-1";
  harness.runtimeState.room.memberId = "member-1";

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
