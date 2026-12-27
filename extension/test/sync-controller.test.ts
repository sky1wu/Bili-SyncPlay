import { establishPlayback } from "./playback-session-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import type {
  PlaybackState,
  RoomState,
  SharedVideo,
} from "@bili-syncplay/protocol";
import { createContentRuntimeState } from "../src/content/runtime-state";
import { installClockStubs } from "./clock-stubs";

/** A wall-clock reading, deliberately nowhere near the tests' monotonic values. */
const WIRE_UPDATED_AT = 1_700_000_000_000;
import { createRoomStateController } from "../src/content/room-state-controller";
import { createToastCoordinatorState } from "../src/content/toast";
import { createSyncController } from "../src/content/sync-controller";

function installWindowStub() {
  const originalWindow = globalThis.window;
  const scheduled: Array<() => void> = [];
  let nextTimer = 1;

  const windowStub = {
    setTimeout(callback: () => void) {
      scheduled.push(callback);
      return nextTimer++;
    },
    clearTimeout(_timer: number) {},
  };

  Object.assign(globalThis, { window: windowStub });

  return {
    scheduled,
    restore() {
      Object.assign(globalThis, { window: originalWindow });
    },
  };
}

function createControllerHarness(remotePauseDebounceMs = 0) {
  const runtimeState = createContentRuntimeState();
  const lastAppliedVersionByActor = new Map<
    string,
    { serverTime: number; seq: number }
  >();
  const debugLogs: string[] = [];
  const runtimeMessages: Array<unknown> = [];
  let hydration: Parameters<
    typeof createSyncController
  >[0]["requestRoomStateHydration"] = async () => null;
  let now = 10_000;
  let currentPlaybackVideo: SharedVideo | null = null;
  let sharedVideo: SharedVideo | null = null;
  let videoElement: HTMLVideoElement | null = null;
  let nextSequence = 1;
  let reserve = async (): Promise<number | null> => nextSequence++;
  let currentPlaybackVideoOverride: (() => Promise<SharedVideo | null>) | null =
    null;
  let sendPlaybackUpdateOverride:
    ((payload: PlaybackState) => Promise<{ ok: boolean } | null>) | null = null;

  const controller = createSyncController({
    runtimeState,
    lastAppliedVersionByActor,
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: () => reserve(),
    markBroadcastAt: () => {},
    getMonotonicNow: () => now,
    debugLog: (message) => {
      debugLogs.push(message);
    },
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      runtimeMessages.push({ type: "content:playback-update", payload });
      if (sendPlaybackUpdateOverride) {
        return await sendPlaybackUpdateOverride(payload);
      }
      return null;
    },
    requestRoomStateHydration: () => hydration(),
    getVideoElement: () => videoElement,
    getCurrentPlaybackVideo: async () =>
      currentPlaybackVideoOverride
        ? await currentPlaybackVideoOverride()
        : currentPlaybackVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  return {
    runtimeState,
    controller,
    debugLogs,
    runtimeMessages,
    setHydration(fn: typeof hydration) {
      hydration = fn;
    },
    setReserve(fn: typeof reserve) {
      reserve = fn;
    },
    setNow(value: number) {
      now = value;
    },
    setCurrentPlaybackVideo(video: SharedVideo | null) {
      currentPlaybackVideo = video;
    },
    setCurrentPlaybackVideoOverride(
      override: (() => Promise<SharedVideo | null>) | null,
    ) {
      currentPlaybackVideoOverride = override;
    },
    setSendPlaybackUpdateOverride(
      override:
        ((payload: PlaybackState) => Promise<{ ok: boolean } | null>) | null,
    ) {
      sendPlaybackUpdateOverride = override;
    },
    setSharedVideo(video: SharedVideo | null) {
      sharedVideo = video;
    },
    setVideoElement(video: HTMLVideoElement | null) {
      videoElement = video;
    },
  };
}

function createPlaybackState(
  overrides: Partial<PlaybackState> = {},
): PlaybackState {
  return {
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    currentTime: 24,
    playState: "playing",
    playbackRate: 1,
    updatedAt: 1,
    serverTime: 1,
    actorId: "remote-member",
    seq: 1,
    ...overrides,
  };
}

function createRoomState(
  playbackOverrides: Partial<PlaybackState> = {},
): RoomState {
  const playback = createPlaybackState(playbackOverrides);
  return {
    roomCode: "ROOM01",
    sharedVideo: {
      videoId: "BV1xx411c7mD",
      url: playback.url,
      title: "Video",
    },
    playback,
    members: [],
  };
}

/**
 * `paused` / `readyState` 在 lib.dom 里是只读的,但这些用例要直接改写它们来模拟
 * 播放器状态变化,所以桩类型把这两项放开为可写。
 */
type StubVideoElement = Omit<HTMLVideoElement, "paused" | "readyState"> & {
  paused: boolean;
  readyState: number;
};

function createVideo(
  overrides: Partial<HTMLVideoElement> = {},
): StubVideoElement {
  return {
    paused: false,
    readyState: 4,
    duration: 120,
    currentTime: 24,
    playbackRate: 1,
    pause() {},
    play: async () => undefined,
    ...overrides,
  } as unknown as StubVideoElement;
}

test("sync controller skips playback broadcast before hydration becomes ready", async () => {
  const harness = createControllerHarness();
  const video = {
    paused: false,
    readyState: 4,
    currentTime: 12,
    playbackRate: 1,
  } as HTMLVideoElement;

  await harness.controller.broadcastPlayback(video);

  assert.equal(harness.runtimeMessages.length, 0);
  assert.equal(
    harness.debugLogs.includes("Skip broadcast before hydration ready"),
    true,
  );
});

test("sync controller drops a broadcast whose video resolution outlives its playback context", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({ paused: false, currentTime: 12 });
  let resolveCurrentVideo!: (video: SharedVideo | null) => void;
  const pendingCurrentVideo = new Promise<SharedVideo | null>((resolve) => {
    resolveCurrentVideo = resolve;
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setCurrentPlaybackVideoOverride(() => pendingCurrentVideo);

  const pendingBroadcast = harness.controller.broadcastPlayback(video, "play");
  harness.controller.resetPlaybackSyncState("shared url changed");
  resolveCurrentVideo(sharedVideo);
  await pendingBroadcast;

  assert.equal(harness.runtimeMessages.length, 0);
  assert.equal(
    harness.debugLogs.includes(
      "Dropped stale playback broadcast after resolving the current video",
    ),
    true,
  );
});

test("sync controller broadcasts an authoritative bangumi episode over a season fallback", async () => {
  const harness = createControllerHarness();
  const seasonFallback = {
    videoId: "ss357",
    url: "https://www.bilibili.com/bangumi/play/ss357",
    title: "Season",
  };
  const resolvedEpisode = {
    videoId: "ep508404",
    url: "https://www.bilibili.com/bangumi/play/ep508404",
    title: "Episode 46",
  };
  const video = createVideo({ paused: false, currentTime: 12 });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(seasonFallback);
  harness.setCurrentPlaybackVideo(resolvedEpisode);
  harness.setVideoElement(video);

  await harness.controller.broadcastPlayback(video, "play");

  assert.equal(harness.runtimeMessages.length, 1);
  assert.equal(
    (harness.runtimeMessages[0] as { payload: PlaybackState }).payload.url,
    resolvedEpisode.url,
  );
});

test("sync controller does not reacquire identity for a confirmed natural end", async () => {
  const harness = createControllerHarness();
  const seasonFallback = {
    videoId: "ss357",
    url: "https://www.bilibili.com/bangumi/play/ss357",
    title: "Season",
  };
  const confirmedEpisode = {
    videoId: "ep508404",
    url: "https://www.bilibili.com/bangumi/play/ep508404",
    title: "Episode 46",
  };
  const video = createVideo({ paused: true, currentTime: 120 });
  let currentPlaybackReads = 0;

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM42";
  harness.runtimeState.activeSharedUrl = confirmedEpisode.url;
  harness.runtimeState.localMemberId = "member-1";
  harness.runtimeState.activeSharedByMemberId = "member-1";
  harness.setSharedVideo(seasonFallback);
  harness.setVideoElement(video);
  harness.setCurrentPlaybackVideoOverride(async () => {
    currentPlaybackReads += 1;
    return null;
  });

  await harness.controller.broadcastConfirmedPlayback(
    video,
    confirmedEpisode,
    "pause",
    true,
  );

  assert.equal(currentPlaybackReads, 0);
  assert.equal(harness.runtimeMessages.length, 1);
  const payload = (harness.runtimeMessages[0] as { payload: PlaybackState })
    .payload;
  assert.equal(payload.url, confirmedEpisode.url);
  assert.equal(payload.playState, "paused");
  assert.equal(payload.naturalEnd, true);
});

test("sync controller does not apply a mutable navigation identity gate to a confirmed natural end", async () => {
  const harness = createControllerHarness();
  const confirmedEpisode = {
    videoId: "ep508404",
    url: "https://www.bilibili.com/bangumi/play/ep508404",
    title: "Episode 46",
  };
  const video = createVideo({ paused: true, currentTime: 120 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM42";
  harness.runtimeState.activeSharedUrl = confirmedEpisode.url;
  harness.runtimeState.localMemberId = "member-1";
  harness.runtimeState.activeSharedByMemberId = "member-1";
  harness.runtimeState.postNavigationAnchorSharedUrl = confirmedEpisode.url;
  harness.runtimeState.postNavigationAnchorSetAt = 9_500;
  harness.setNow(10_000);
  harness.setVideoElement(video);

  await harness.controller.broadcastConfirmedPlayback(
    video,
    confirmedEpisode,
    "pause",
    true,
  );

  assert.equal(harness.runtimeMessages.length, 1);
  assert.equal(
    harness.runtimeState.postNavigationAnchorSharedUrl,
    confirmedEpisode.url,
  );
});

test("sync controller keeps a newer local version when acknowledgements arrive out of order", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({ paused: false, currentTime: 12 });
  const acknowledgements = new Map<
    number,
    (response: { ok: boolean }) => void
  >();

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setSendPlaybackUpdateOverride(
    (payload) =>
      new Promise((resolve) => {
        acknowledgements.set(payload.seq, resolve);
      }),
  );

  const firstBroadcast = harness.controller.broadcastPlayback(video, "play");
  await new Promise<void>((done) => setImmediate(done));
  video.currentTime = 13;
  const secondBroadcast = harness.controller.broadcastPlayback(video, "play");
  await new Promise<void>((done) => setImmediate(done));

  assert.equal(acknowledgements.has(1), true);
  assert.equal(acknowledgements.has(2), true);
  acknowledgements.get(2)?.({ ok: true });
  await secondBroadcast;
  assert.equal(harness.runtimeState.lastLocalPlaybackVersion?.seq, 2);

  acknowledgements.get(1)?.({ ok: true });
  await firstBroadcast;
  assert.equal(harness.runtimeState.lastLocalPlaybackVersion?.seq, 2);
  assert.equal(
    harness.debugLogs.includes(
      "Ignored stale playback update acknowledgement seq=1",
    ),
    true,
  );
});

test("sync controller invalidates a queued remote-stop pause on playback reset", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  let pauseCalls = 0;
  const video = createVideo({
    paused: false,
    currentTime: 12,
    pause() {
      pauseCalls += 1;
    },
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.activeSharedUrl = sharedVideo.url;
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.pauseHoldUntil = 11_000;
  harness.runtimeState.pauseStartedAt = 9_900;
  harness.runtimeState.pauseClassifiedAsBuffer = true;
  harness.setNow(10_000);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  try {
    await harness.controller.broadcastPlayback(video, "play");
    assert.equal(windowHarness.scheduled.length, 1);

    const previousGeneration = harness.runtimeState.playbackContextGeneration;
    harness.controller.resetPlaybackSyncState("shared url changed");
    windowHarness.scheduled[0]?.();

    assert.equal(
      harness.runtimeState.playbackContextGeneration,
      previousGeneration + 1,
    );
    assert.equal(pauseCalls, 0);
    // The room-level reset must NOT touch the local pause classification: the
    // element is still sitting in the very pause it describes, and the pending
    // buffer-pause upgrade verifies itself against these fields (#258).
    assert.equal(harness.runtimeState.pauseStartedAt, 9_900);
    assert.equal(harness.runtimeState.pauseClassifiedAsBuffer, true);
  } finally {
    windowHarness.restore();
  }
});

test("sync controller accepts empty room hydration and clears active shared url", async () => {
  const harness = createControllerHarness();
  harness.runtimeState.activeSharedUrl =
    "https://www.bilibili.com/video/BV1xx411c7mD";
  harness.runtimeState.playbackPhase = "loading";

  await harness.controller.applyRoomState({
    roomCode: "ROOM01",
    sharedVideo: null,
    playback: null,
    members: [],
  });

  assert.equal(harness.runtimeState.activeSharedUrl, null);
  assert.equal(harness.runtimeState.playbackPhase, "ready");
});

test("sync controller schedules hydration retry when room exists but initial room state is still unavailable", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  harness.runtimeState.activeRoomCode = "ROOM02";

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 10_000,
    debugLog: (message) => {
      harness.debugLogs.push(message);
    },
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async () => null,
    requestRoomStateHydration: async () => ({
      memberId: "member-2",
      roomCode: "ROOM02",
    }),
    getVideoElement: () => null,
    getCurrentPlaybackVideo: async () => null,
    getSharedVideo: () => null,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  try {
    await harness.controller.hydrateRoomState();

    assert.equal(windowHarness.scheduled.length, 1);
    assert.equal(
      harness.debugLogs.some((message) =>
        message.includes("Hydrate pending for ROOM02"),
      ),
      true,
    );
    assert.equal(harness.runtimeState.playbackPhase, "loading");
  } finally {
    windowHarness.restore();
  }
});

test("sync controller suppresses follow-up local broadcast after applying a late remote playback state", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24.1,
  });

  harness.runtimeState.playbackPhase = "resolving";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 8,
      serverTime: 19_900,
      currentTime: 24,
      playState: "playing",
    }),
  );

  harness.setNow(22_050);
  await harness.controller.broadcastPlayback(video, "timeupdate");

  assert.equal(harness.runtimeMessages.length, 0);
  assert.equal(harness.runtimeState.remoteFollowPlayingUntil > 22_050, true);
});

test("sync controller uses rate-only reconcile for medium playing drift", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  try {
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 24.8,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    assert.ok(Math.abs(video.currentTime - 24) < 0.001);
    assert.ok(Math.abs(video.playbackRate - 1.16) < 0.001);
    assert.equal(
      harness.debugLogs.some(
        (message) =>
          message.includes("Playback reconcile") &&
          message.includes("mode=rate-only") &&
          message.includes("wroteTime=false") &&
          message.includes("wroteRate=true"),
      ),
      true,
    );
    // The rate bump must register a self-restoring session so the elevated
    // catch-up rate cannot persist when no corrective remote update follows.
    assert.equal(
      harness.debugLogs.some((message) =>
        message.includes("Started soft apply"),
      ),
      true,
    );

    // Reaching the stale snapshot target must NOT restore the base rate early:
    // the remote head keeps advancing, so converging on the old target would
    // leave residual drift. The drift (0.8s) at a 0.16x offset needs ~5s to
    // close, well beyond the moment the playhead passes the snapshot target.
    video.currentTime = 24.8;
    harness.setNow(20_500);
    harness.controller.maintainActiveSoftApply(video);
    assert.ok(Math.abs(video.playbackRate - 1.16) < 0.001);

    // Once enough real time has elapsed for the rate offset to absorb the drift,
    // the base rate is restored instead of running ahead forever.
    harness.setNow(27_500);
    harness.controller.maintainActiveSoftApply(video);
    assert.ok(Math.abs(video.playbackRate - 1) < 0.001);
    assert.equal(
      harness.debugLogs.some(
        (message) =>
          message.includes("Cancelled soft apply") &&
          message.includes("result=drift-closed"),
      ),
      true,
    );
    // A rate-only catch-up must NOT arm the soft-apply cooldown, otherwise the
    // next genuine remote reconcile would be suppressed and the residual drift
    // would persist.
    assert.equal(harness.runtimeState.softApplyCooldownUntil, 0);
  } finally {
    windowHarness.restore();
  }
});

test("sync controller does not downgrade explicit seek under rate-only thresholds", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 10,
      serverTime: 19_900,
      currentTime: 24.8,
      playState: "playing",
      playbackRate: 1,
      syncIntent: "explicit-seek",
    }),
  );

  assert.ok(Math.abs(video.currentTime - 24.8) < 0.001);
  assert.equal(
    harness.debugLogs.some(
      (message) =>
        message.includes("Playback reconcile") &&
        message.includes("mode=hard-seek") &&
        message.includes("reason=explicit-seek"),
    ),
    true,
  );
});

test("sync controller logs reconcile decisions for soft apply and ignore paths", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  try {
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 25.1,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    video.currentTime = 25;
    harness.controller.maintainActiveSoftApply(video);

    video.currentTime = 24.92;
    harness.setNow(22_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 11,
        serverTime: 21_900,
        currentTime: 25.05,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    assert.equal(
      harness.debugLogs.some(
        (message) =>
          message.includes("Playback reconcile") &&
          message.includes("mode=soft-apply") &&
          message.includes("wroteTime=true") &&
          message.includes("wroteRate=true"),
      ),
      true,
    );
    assert.equal(
      harness.debugLogs.some(
        (message) =>
          message.includes("Ignored remote playback") &&
          message.includes("result=within-threshold-noop"),
      ),
      true,
    );
  } finally {
    windowHarness.restore();
  }
});

test("sync controller suppresses the waiting event chain triggered by soft apply", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    readyState: 2,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  try {
    harness.setNow(20_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 25.1,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    harness.setNow(20_050);
    await harness.controller.broadcastPlayback(video, "waiting");

    assert.equal(harness.runtimeMessages.length, 0);
    assert.equal(
      harness.debugLogs.some(
        (message) =>
          message.includes("Skip broadcast") &&
          message.includes("result=programmatic-waiting"),
      ),
      true,
    );
  } finally {
    windowHarness.restore();
  }
});

test("sync controller keeps the remote follow window through buffering and suppresses the later playing event", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    readyState: 2,
    currentTime: 24.05,
  });

  harness.runtimeState.playbackPhase = "resolving";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 8,
      serverTime: 19_900,
      currentTime: 24,
      playState: "playing",
    }),
  );

  harness.setNow(20_100);
  await harness.controller.broadcastPlayback(video, "waiting");

  video.readyState = 4;
  harness.setNow(20_900);
  await harness.controller.broadcastPlayback(video, "playing");

  assert.equal(harness.runtimeMessages.length, 0);
  assert.equal(harness.runtimeState.remoteFollowPlayingUntil > 20_900, true);
});

test("sync controller does not force-pause local playback after remote buffering", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  let pauseCalls = 0;
  const video = createVideo({
    paused: false,
    readyState: 4,
    currentTime: 24.04,
    pause() {
      pauseCalls += 1;
    },
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 8,
      serverTime: 19_900,
      currentTime: 24,
      playState: "buffering",
    }),
  );

  assert.equal(pauseCalls, 0);
  assert.equal(harness.runtimeState.intendedPlayState, "buffering");

  harness.setNow(20_050);
  await harness.controller.broadcastPlayback(video, "timeupdate");

  assert.equal(pauseCalls, 0);
  assert.notEqual(harness.runtimeState.intendedPlayState, "paused");
  assert.equal(
    harness.debugLogs.some((message) => message.includes("remote-stop-hold")),
    false,
  );
});

test("sync controller allows explicit user seek inside the silence window", async (t) => {
  const harness = createControllerHarness();
  // `updatedAt` is a WIRE field and stays on the wall clock; every window this
  // test exercises is on the injected monotonic clock (`setNow`). Pinning the
  // wall clock to a value far from the monotonic one is what makes the payload
  // assertion below prove the two are separate domains rather than one clock.
  const clock = installClockStubs({ wall: WIRE_UPDATED_AT, monotonic: 0 });
  t.after(() => clock.restore());
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 36.1,
  });

  harness.runtimeState.playbackPhase = "resolving";
  harness.runtimeState.localMemberId = "local-member";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 9,
      serverTime: 19_950,
      currentTime: 36,
      playState: "playing",
    }),
  );

  harness.runtimeState.lastExplicitUserAction = {
    kind: "seek",
    at: 21_950,
  };

  harness.setNow(22_000);
  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeMessages.length, 1);
  assert.deepEqual(harness.runtimeMessages[0], {
    type: "content:playback-update",
    payload: {
      url: sharedVideo.url,
      currentTime: 36.1,
      playState: "playing",
      syncIntent: "explicit-seek",
      playbackRate: 1,
      updatedAt: WIRE_UPDATED_AT,
      serverTime: 0,
      actorId: "local-member",
      seq: 1,
    },
  });
  assert.equal(
    harness.debugLogs.some((message) =>
      message.includes("Allowed explicit user event"),
    ),
    true,
  );
});

function createSeekFromBufferingHarness() {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setNow(22_000);
  harness.runtimeState.lastExplicitUserAction = { kind: "seek", at: 21_950 };

  return { harness, sharedVideo };
}

function lastBroadcastPlayState(harness: {
  runtimeMessages: Array<unknown>;
}): string | undefined {
  const message = harness.runtimeMessages.at(-1) as
    { payload?: { playState?: string } } | undefined;
  return message?.payload?.playState;
}

test("sync controller broadcasts a seek started while buffering as playing", async () => {
  const { harness } = createSeekFromBufferingHarness();
  // readyState < 3 with paused=false is exactly what getPlayState reads as
  // `buffering`: this side is stalled, and the user seeks anyway.
  const video = createVideo({ paused: false, readyState: 2, currentTime: 90 });
  harness.setVideoElement(video);
  harness.runtimeState.intendedPlayState = "buffering";
  harness.runtimeState.explicitSeekOriginPlayState = "buffering";

  await harness.controller.broadcastPlayback(video, "seeked");

  // Without this the frozen target goes out as `buffering`, and receivers that
  // are already ahead of it drop the jump via `buffering-not-authoritative`.
  assert.equal(lastBroadcastPlayState(harness), "playing");
});

test("sync controller keeps stall events after a seek-from-buffering as buffering", async () => {
  const { harness } = createSeekFromBufferingHarness();
  const video = createVideo({ paused: false, readyState: 2, currentTime: 90 });
  harness.setVideoElement(video);
  // The forced `seeking` broadcast above already wrote `intendedPlayState` back
  // to "playing", which is precisely why the stall branch cannot rely on it.
  harness.runtimeState.intendedPlayState = "playing";
  harness.runtimeState.explicitSeekOriginPlayState = "buffering";

  await harness.controller.broadcastPlayback(video, "waiting");

  // Forcing this to `playing` would publish the still-frozen position as a
  // healthy one and drag members who already followed the jump back to it.
  assert.equal(lastBroadcastPlayState(harness), "buffering");
});

test("sync controller still forces stall events after a healthy seek to playing", async () => {
  const { harness } = createSeekFromBufferingHarness();
  const video = createVideo({ paused: false, readyState: 2, currentTime: 90 });
  harness.setVideoElement(video);
  harness.runtimeState.intendedPlayState = "playing";
  // The seek began from healthy playback, so the stall is the seek's own
  // momentary rebuffer — unchanged behaviour.
  harness.runtimeState.explicitSeekOriginPlayState = "playing";

  await harness.controller.broadcastPlayback(video, "waiting");

  assert.equal(lastBroadcastPlayState(harness), "playing");
});

test("sync controller keeps a seek started while paused as paused", async () => {
  const { harness } = createSeekFromBufferingHarness();
  // Scrubbing a paused video: the element stays paused throughout.
  const video = createVideo({ paused: true, readyState: 4, currentTime: 90 });
  harness.setVideoElement(video);
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.explicitSeekOriginPlayState = "paused";

  await harness.controller.broadcastPlayback(video, "seeked");

  // Forcing this to `playing` would tell every member to start playing.
  assert.equal(lastBroadcastPlayState(harness), "paused");
});

test("sync controller lets the seek grace window expire back to the real state", async () => {
  const { harness } = createSeekFromBufferingHarness();
  const video = createVideo({ paused: false, readyState: 2, currentTime: 90 });
  harness.setVideoElement(video);
  harness.runtimeState.intendedPlayState = "playing";
  harness.runtimeState.explicitSeekOriginPlayState = "buffering";
  // userGestureGraceMs is 300 in this harness, so the recorded seek at 21_950
  // is no longer recent and stops governing the broadcast at all.
  harness.setNow(23_000);

  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(lastBroadcastPlayState(harness), "buffering");
});

test("sync controller does not treat a seek as explicit after a forced pause invalidates it", async (t) => {
  const harness = createControllerHarness();
  // `updatedAt` is a WIRE field and stays on the wall clock; every window this
  // test exercises is on the injected monotonic clock (`setNow`). Pinning the
  // wall clock to a value far from the monotonic one is what makes the payload
  // assertion below prove the two are separate domains rather than one clock.
  const clock = installClockStubs({ wall: WIRE_UPDATED_AT, monotonic: 0 });
  t.after(() => clock.restore());
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: true,
    currentTime: 30,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.lastExplicitUserAction = {
    kind: "seek",
    at: 21_950,
  };
  harness.runtimeState.lastForcedPauseAt = 21_975;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  harness.setNow(22_000);
  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeMessages.length, 1);
  assert.deepEqual(harness.runtimeMessages[0], {
    type: "content:playback-update",
    payload: {
      url: sharedVideo.url,
      currentTime: 30,
      playState: "paused",
      syncIntent: undefined,
      playbackRate: 1,
      updatedAt: WIRE_UPDATED_AT,
      serverTime: 0,
      actorId: "local-member",
      seq: 1,
    },
  });
  assert.equal(
    harness.debugLogs.some((message) =>
      message.includes("Allowed explicit user event"),
    ),
    false,
  );
});

test("sync controller marks explicit user ratechange with explicit-ratechange intent", async (t) => {
  const harness = createControllerHarness();
  // `updatedAt` is a WIRE field and stays on the wall clock; every window this
  // test exercises is on the injected monotonic clock (`setNow`). Pinning the
  // wall clock to a value far from the monotonic one is what makes the payload
  // assertion below prove the two are separate domains rather than one clock.
  const clock = installClockStubs({ wall: WIRE_UPDATED_AT, monotonic: 0 });
  t.after(() => clock.restore());
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 36.1,
    playbackRate: 1.5,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.runtimeState.lastExplicitUserAction = {
    kind: "ratechange",
    at: 21_950,
  };

  harness.setNow(22_000);
  await harness.controller.broadcastPlayback(video, "ratechange");

  assert.equal(harness.runtimeMessages.length, 1);
  assert.deepEqual(harness.runtimeMessages[0], {
    type: "content:playback-update",
    payload: {
      url: sharedVideo.url,
      currentTime: 36.1,
      playState: "playing",
      syncIntent: "explicit-ratechange",
      playbackRate: 1.5,
      updatedAt: WIRE_UPDATED_AT,
      serverTime: 0,
      actorId: "local-member",
      seq: 1,
    },
  });
});

test("sync controller ignores remote explicit seek while local explicit seek is still pending", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 50.88,
    playbackRate: 1,
  });

  harness.runtimeState.playbackPhase = "resolving";
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedUrl = sharedVideo.url;
  harness.runtimeState.pendingLocalPlaybackOverride = {
    kind: "seek",
    url: sharedVideo.url,
    targetTime: 50.88,
    seq: 52,
    expiresAt: 25_000,
  };
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(23_500);

  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 75,
      serverTime: 23_400,
      currentTime: 250.75,
      playState: "playing",
      playbackRate: 1,
      syncIntent: "explicit-seek",
    }),
  );

  assert.notEqual(harness.runtimeState.pendingLocalPlaybackOverride, null);
  assert.equal(
    harness.debugLogs.some((message) =>
      message.includes("result=pending-local-explicit-seek"),
    ),
    true,
  );
  assert.equal(
    harness.debugLogs.some((message) =>
      message.includes("reason=incoming-explicit-seek"),
    ),
    false,
  );
  assert.equal(
    harness.debugLogs.some((message) => message.includes("Apply playback")),
    false,
  );
});

test("sync controller suppresses repeated apply during the soft-apply cooldown window", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  try {
    harness.setNow(20_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 25.1,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    assert.ok(Math.abs(video.currentTime - 24.4) < 0.001);
    assert.ok(Math.abs(video.playbackRate - 1.16) < 0.001);

    video.currentTime = 25;
    harness.controller.maintainActiveSoftApply(video);
    assert.ok(Math.abs(video.playbackRate - 1) < 0.001);
    assert.equal(harness.runtimeState.softApplyCooldownUntil > 20_000, true);

    harness.setNow(22_000);
    video.currentTime = 26;
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 11,
        serverTime: 21_900,
        currentTime: 27.1,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    assert.ok(Math.abs(video.currentTime - 26) < 0.001);
    assert.ok(Math.abs(video.playbackRate - 1) < 0.001);

    const startedSoftApplyLogs = harness.debugLogs.filter((message) =>
      message.includes("Started soft apply"),
    );
    assert.equal(startedSoftApplyLogs.length, 1);
    assert.equal(
      harness.debugLogs.some(
        (message) =>
          message.includes("Cancelled soft apply") &&
          message.includes("result=converged"),
      ),
      true,
    );
    assert.equal(
      harness.debugLogs.some(
        (message) =>
          message.includes("Ignored remote playback") &&
          message.includes("result=cooldown-suppress"),
      ),
      true,
    );
  } finally {
    windowHarness.restore();
  }
});

test("sync controller does not arm cooldown when soft apply times out", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  try {
    harness.setNow(20_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 25.1,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    harness.setNow(22_500);
    harness.controller.maintainActiveSoftApply(video);

    assert.equal(harness.runtimeState.softApplyCooldownUntil, 0);
    assert.equal(harness.runtimeState.softApplyCooldownUrl, null);
    assert.ok(Math.abs(video.playbackRate - 1) < 0.001);

    harness.setNow(22_600);
    video.currentTime = 26;
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 11,
        serverTime: 22_500,
        currentTime: 27.1,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    assert.ok(Math.abs(video.currentTime - 26.4) < 0.001);
    assert.ok(Math.abs(video.playbackRate - 1.16) < 0.001);
    assert.equal(
      harness.debugLogs.some(
        (message) =>
          message.includes("Ignored remote playback") &&
          message.includes("result=cooldown-suppress"),
      ),
      false,
    );
    assert.equal(
      harness.debugLogs.filter((message) =>
        message.includes("Started soft apply"),
      ).length,
      2,
    );
  } finally {
    windowHarness.restore();
  }
});

test("sync controller cooldown still allows remote pause and resume control", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  let pauseCalls = 0;
  let playCalls = 0;
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 1,
  });
  video.pause = () => {
    pauseCalls += 1;
    video.paused = true;
  };
  video.play = async () => {
    playCalls += 1;
    video.paused = false;
  };

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  try {
    harness.setNow(20_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 25.1,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    video.currentTime = 25;
    harness.controller.maintainActiveSoftApply(video);
    assert.equal(harness.runtimeState.softApplyCooldownUntil > 20_000, true);
    pauseCalls = 0;
    playCalls = 0;

    harness.setNow(21_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 11,
        serverTime: 20_900,
        currentTime: 25.1,
        playState: "paused",
        playbackRate: 1,
      }),
    );

    assert.equal(pauseCalls, 1);
    assert.equal(video.paused, true);

    harness.setNow(21_500);
    video.currentTime = 25.1;
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 12,
        serverTime: 21_400,
        currentTime: 25.7,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    assert.equal(playCalls, 1);
    assert.equal(video.paused, false);
    assert.equal(
      harness.debugLogs.some((message) =>
        message.includes("result=cooldown-suppress"),
      ),
      false,
    );
  } finally {
    windowHarness.restore();
  }
});

test("sync controller cooldown does not suppress explicit seek or explicit ratechange", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  try {
    harness.setNow(20_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 25.1,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    video.currentTime = 25;
    harness.controller.maintainActiveSoftApply(video);
    assert.equal(harness.runtimeState.softApplyCooldownUntil > 20_000, true);

    harness.setNow(21_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 11,
        serverTime: 20_900,
        currentTime: 40,
        playState: "playing",
        playbackRate: 1,
        syncIntent: "explicit-seek",
      }),
    );

    assert.ok(Math.abs(video.currentTime - 40) < 0.001);

    harness.setNow(21_500);
    video.currentTime = 40;
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 12,
        serverTime: 21_400,
        currentTime: 40.2,
        playState: "playing",
        playbackRate: 1.5,
        syncIntent: "explicit-ratechange",
      }),
    );

    assert.ok(Math.abs(video.playbackRate - 1.5) < 0.001);
    assert.equal(
      harness.debugLogs.some((message) =>
        message.includes("result=cooldown-suppress"),
      ),
      false,
    );
  } finally {
    windowHarness.restore();
  }
});

test("sync controller avoids repeated correction loops after a short 2x buffer", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 2,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  try {
    harness.setNow(20_000);
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 25.7,
        playState: "playing",
        playbackRate: 2,
      }),
    );

    assert.ok(video.currentTime > 24);
    assert.ok(video.currentTime < 24.4);
    assert.ok(video.playbackRate > 2.1);

    video.currentTime = 25.58;
    harness.controller.maintainActiveSoftApply(video);
    assert.ok(Math.abs(video.playbackRate - 2) < 0.001);
    assert.equal(harness.runtimeState.softApplyCooldownUntil > 20_000, true);

    harness.setNow(21_500);
    video.currentTime = 26.6;
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 11,
        serverTime: 21_400,
        currentTime: 27.9,
        playState: "playing",
        playbackRate: 2,
      }),
    );

    assert.ok(Math.abs(video.currentTime - 26.6) < 0.001);
    assert.ok(Math.abs(video.playbackRate - 2) < 0.001);
    assert.equal(
      harness.debugLogs.filter((message) =>
        message.includes("Started soft apply"),
      ).length,
      1,
    );
    assert.equal(
      harness.debugLogs.some((message) =>
        message.includes("result=cooldown-suppress"),
      ),
      true,
    );
  } finally {
    windowHarness.restore();
  }
});

test("sync controller blocks broadcast while post-navigation anchor still matches resolved url", async () => {
  const harness = createControllerHarness();
  const anchorUrl = "https://www.bilibili.com/bangumi/play/ep1231523";
  const sharedVideo: SharedVideo = {
    videoId: "ep1231523",
    url: anchorUrl,
    title: "Episode 1",
  };
  const video = createVideo({ paused: true, currentTime: 0.22 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedUrl = anchorUrl;
  harness.runtimeState.postNavigationAnchorSharedUrl = anchorUrl;
  harness.runtimeState.postNavigationAnchorSetAt = 19_000;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.broadcastPlayback(video, "play");

  assert.equal(harness.runtimeMessages.length, 0);
  assert.equal(
    harness.runtimeState.postNavigationAnchorSharedUrl,
    anchorUrl,
    "anchor must remain set while resolved url matches it",
  );
  assert.equal(
    harness.debugLogs.some(
      (message) =>
        message.includes("post-navigation-stale-url") ||
        message.includes("result=post-navigation-stale-url"),
    ),
    true,
  );
});

test("sync controller releases post-navigation anchor after settle timeout for equivalent route", async () => {
  const harness = createControllerHarness();
  const anchorUrl = "https://www.bilibili.com/bangumi/play/ep1231523";
  const sharedVideo: SharedVideo = {
    videoId: "ep1231523",
    url: anchorUrl,
    title: "Episode 1",
  };
  const video = createVideo({ paused: false, currentTime: 8 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedUrl = anchorUrl;
  harness.runtimeState.postNavigationAnchorSharedUrl = anchorUrl;
  harness.runtimeState.postNavigationAnchorSetAt = 18_500;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.broadcastPlayback(video, "play");

  assert.equal(harness.runtimeState.postNavigationAnchorSharedUrl, null);
  assert.equal(harness.runtimeMessages.length >= 1, true);
  assert.equal(
    harness.debugLogs.some((message) =>
      message.includes("Cleared post-navigation settle anchor after timeout"),
    ),
    true,
  );
});

test("sync controller releases post-navigation anchor and broadcasts once resolved url moves off it", async () => {
  const harness = createControllerHarness();
  const anchorUrl = "https://www.bilibili.com/bangumi/play/ep1231523";
  const newUrl = "https://www.bilibili.com/bangumi/play/ep1231525";
  const newSharedVideo: SharedVideo = {
    videoId: "ep1231525",
    url: newUrl,
    title: "Episode 1 - 新番剧",
  };
  const video = createVideo({ paused: false, currentTime: 5 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedUrl = newUrl;
  harness.runtimeState.postNavigationAnchorSharedUrl = anchorUrl;
  harness.runtimeState.postNavigationAnchorSetAt = 20_000;
  harness.setSharedVideo(newSharedVideo);
  harness.setCurrentPlaybackVideo(newSharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.broadcastPlayback(video, "play");

  assert.equal(harness.runtimeState.postNavigationAnchorSharedUrl, null);
  assert.equal(
    harness.runtimeMessages.length >= 1,
    true,
    "broadcast should proceed once resolved url differs from the anchor",
  );
});

test("sync controller suppresses broadcast while sharer end-of-video marker matches the shared url", async () => {
  const harness = createControllerHarness();
  const sharedUrl = "https://www.bilibili.com/video/BVshared?p=1";
  const sharedVideo: SharedVideo = {
    videoId: "BVshared:p1",
    url: sharedUrl,
    title: "Shared Video",
  };
  const video = createVideo({ paused: false, currentTime: 0 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.activeSharedUrl = sharedUrl;
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedByMemberId = "local-member";
  harness.runtimeState.sharerEndedSuppressionUrl = sharedUrl;
  harness.runtimeState.sharerEndedSuppressionUntil = 23_000;
  harness.runtimeState.sharerEndedSuppressionArmedAt = 19_000;
  harness.runtimeState.lastUserGestureAt = 0;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  // The natural-end pause for the old shared video must not leak out as a
  // "paused the video" against it during the autoplay-next handoff.
  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 0);
  assert.equal(
    harness.runtimeState.sharerEndedSuppressionUrl,
    sharedUrl,
    "marker must remain set while still suppressing the ended shared url",
  );
  assert.equal(
    harness.debugLogs.some((message) =>
      message.includes("sharer-ended-handoff"),
    ),
    true,
  );
});

test("sync controller releases sharer end-of-video marker after timeout", async () => {
  const harness = createControllerHarness();
  const sharedUrl = "https://www.bilibili.com/video/BVshared?p=1";
  const sharedVideo: SharedVideo = {
    videoId: "BVshared:p1",
    url: sharedUrl,
    title: "Shared Video",
  };
  const video = createVideo({ paused: false, currentTime: 0 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.activeSharedUrl = sharedUrl;
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedByMemberId = "local-member";
  harness.runtimeState.sharerEndedSuppressionUrl = sharedUrl;
  harness.runtimeState.sharerEndedSuppressionUntil = 19_000;
  harness.runtimeState.sharerEndedSuppressionArmedAt = 16_000;
  harness.runtimeState.lastUserGestureAt = 0;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeState.sharerEndedSuppressionUrl, null);
  assert.equal(harness.runtimeState.sharerEndedSuppressionUntil, 0);
  assert.equal(harness.runtimeState.sharerEndedSuppressionArmedAt, 0);
  assert.equal(harness.runtimeMessages.length >= 1, true);
});

test("sync controller releases sharer end-of-video marker on a fresh user replay gesture", async () => {
  const harness = createControllerHarness();
  const sharedUrl = "https://www.bilibili.com/video/BVshared?p=1";
  const sharedVideo: SharedVideo = {
    videoId: "BVshared:p1",
    url: sharedUrl,
    title: "Shared Video",
  };
  const video = createVideo({ paused: false, currentTime: 0 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.activeSharedUrl = sharedUrl;
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedByMemberId = "local-member";
  harness.runtimeState.sharerEndedSuppressionUrl = sharedUrl;
  harness.runtimeState.sharerEndedSuppressionUntil = 23_000;
  // The suppression was armed before the replay gesture below.
  harness.runtimeState.sharerEndedSuppressionArmedAt = 19_000;
  // The sharer manually replays the ended video within the gesture grace window,
  // and the gesture postdates the arming, so it counts as a fresh replay.
  harness.runtimeState.lastUserGestureAt = 19_900;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeState.sharerEndedSuppressionUrl, null);
  assert.equal(harness.runtimeMessages.length >= 1, true);
});

test("sync controller keeps suppressing when a stale gesture predates the end-of-video arming", async () => {
  const harness = createControllerHarness();
  const sharedUrl = "https://www.bilibili.com/video/BVshared?p=1";
  const sharedVideo: SharedVideo = {
    videoId: "BVshared:p1",
    url: sharedUrl,
    title: "Shared Video",
  };
  const video = createVideo({ paused: false, currentTime: 0 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.activeSharedUrl = sharedUrl;
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedByMemberId = "local-member";
  harness.runtimeState.sharerEndedSuppressionUrl = sharedUrl;
  harness.runtimeState.sharerEndedSuppressionUntil = 23_000;
  // The suppression was armed AFTER the last gesture: the sharer dragged to the
  // end / pressed play moments before the natural end, then the video ended.
  harness.runtimeState.sharerEndedSuppressionArmedAt = 19_950;
  harness.runtimeState.lastUserGestureAt = 19_900;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  // The next-episode seek-to-0 must stay suppressed: the stale gesture is not a
  // replay, so it must not release the marker and leak a "jumped to 0:00".
  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeMessages.length, 0);
  assert.equal(harness.runtimeState.sharerEndedSuppressionUrl, sharedUrl);
});

test("sync controller releases end-of-video suppression once the local member is no longer the sharer", async () => {
  const harness = createControllerHarness();
  const sharedUrl = "https://www.bilibili.com/video/BVshared?p=1";
  const sharedVideo: SharedVideo = {
    videoId: "BVshared:p1",
    url: sharedUrl,
    title: "Shared Video",
  };
  const video = createVideo({ paused: false, currentTime: 5 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.activeSharedUrl = sharedUrl;
  harness.runtimeState.localMemberId = "local-member";
  // Another member re-shared the same URL: the sharer id flips without a URL
  // change, so resetPlaybackSyncState never ran to clear the marker.
  harness.runtimeState.activeSharedByMemberId = "other-member";
  harness.runtimeState.sharerEndedSuppressionUrl = sharedUrl;
  harness.runtimeState.sharerEndedSuppressionUntil = 23_000;
  harness.runtimeState.sharerEndedSuppressionArmedAt = 19_000;
  harness.runtimeState.lastUserGestureAt = 0;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeState.sharerEndedSuppressionUrl, null);
  assert.equal(harness.runtimeState.sharerEndedSuppressionUntil, 0);
  assert.equal(harness.runtimeState.sharerEndedSuppressionArmedAt, 0);
  assert.equal(harness.runtimeMessages.length >= 1, true);
});

test("sync controller releases sharer end-of-video marker once the resolved url moves on", async () => {
  const harness = createControllerHarness();
  const oldUrl = "https://www.bilibili.com/video/BVshared?p=1";
  const newUrl = "https://www.bilibili.com/video/BVshared?p=2";
  const newSharedVideo: SharedVideo = {
    videoId: "BVshared:p2",
    url: newUrl,
    title: "Shared Video Part 2",
  };
  const video = createVideo({ paused: false, currentTime: 3 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  // The room has not confirmed the next share yet, so activeSharedUrl is still
  // the old video; the resolved page url already moved to the next episode.
  harness.runtimeState.activeSharedUrl = oldUrl;
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedByMemberId = "local-member";
  harness.runtimeState.sharerEndedSuppressionUrl = oldUrl;
  harness.runtimeState.sharerEndedSuppressionUntil = 23_000;
  harness.runtimeState.sharerEndedSuppressionArmedAt = 19_000;
  harness.runtimeState.lastUserGestureAt = 0;
  harness.setSharedVideo(newSharedVideo);
  harness.setCurrentPlaybackVideo(newSharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  await harness.controller.broadcastPlayback(video, "seeked");

  // The marker is released; the broadcast for the new (not-yet-shared) url is
  // then handled by the existing non-shared-video guard, so no message leaks.
  assert.equal(harness.runtimeState.sharerEndedSuppressionUrl, null);
  assert.equal(harness.runtimeState.sharerEndedSuppressionUntil, 0);
});

test("sync controller broadcasts buffering when active pause is classified as buffer", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: true,
    readyState: 4,
    currentTime: 40,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.pauseStartedAt = 20_000;
  harness.runtimeState.pauseClassifiedAsBuffer = true;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 20_400,
    debugLog: (message) => harness.debugLogs.push(message),
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      harness.runtimeMessages.push({
        type: "content:playback-update",
        payload,
      });
      return null;
    },
    requestRoomStateHydration: async () => null,
    getVideoElement: () => video,
    getCurrentPlaybackVideo: async () => sharedVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 1);
  const payload = (
    harness.runtimeMessages[0] as { payload: { playState: string } }
  ).payload;
  assert.equal(payload.playState, "buffering");
});

test("sync controller broadcasts paused once buffer-pause upgrade window elapses", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: true,
    readyState: 4,
    currentTime: 40,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.pauseStartedAt = 20_000;
  harness.runtimeState.pauseClassifiedAsBuffer = true;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 21_700, // 1700ms after pauseStartedAt, past upgrade threshold
    debugLog: (message) => harness.debugLogs.push(message),
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      harness.runtimeMessages.push({
        type: "content:playback-update",
        payload,
      });
      return null;
    },
    requestRoomStateHydration: async () => null,
    getVideoElement: () => video,
    getCurrentPlaybackVideo: async () => sharedVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 1);
  const payload = (
    harness.runtimeMessages[0] as { payload: { playState: string } }
  ).payload;
  assert.equal(payload.playState, "paused");
});

test("sync controller reports paused for a paused video whose last broadcast was buffering", async () => {
  // #258: `intendedPlayState` is written to whatever was last broadcast, so a
  // single buffer-classified pause used to latch every later read of a plainly
  // paused element to `buffering` — including the share snapshot, and including
  // the upgrade re-broadcast that exists to undo it. The state below is what the
  // real flow holds after a load-time buffer pause has been broadcast and its
  // window has elapsed.
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({ paused: true, readyState: 4, currentTime: 40 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.intendedPlayState = "buffering";
  harness.runtimeState.pauseStartedAt = 20_000;
  harness.runtimeState.pauseClassifiedAsBuffer = false;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 21_700,
    debugLog: (message) => harness.debugLogs.push(message),
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      harness.runtimeMessages.push({
        type: "content:playback-update",
        payload,
      });
      return null;
    },
    requestRoomStateHydration: async () => null,
    getVideoElement: () => video,
    getCurrentPlaybackVideo: async () => sharedVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 1);
  const latchedPayload = (
    harness.runtimeMessages[0] as { payload: { playState: string } }
  ).payload;
  assert.equal(latchedPayload.playState, "paused");
});

test("sync controller suppresses the echo of a remote buffering applied to an already-paused element", async () => {
  // #260 review. Applying a remote `buffering` never starts playback, so on an
  // element that is already paused the apply's own `canplay`/`seeking` echoes
  // report `paused` — the only thing that element can say about itself. The
  // programmatic signature says `buffering`, and judging the two incompatible
  // let the echo escape and broadcast `paused` back at a room that was merely
  // buffering, stopping everyone in it.
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({ paused: true, readyState: 4, currentTime: 40 });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.activeSharedUrl = sharedVideo.url;
  // The state left behind by applying a remote `buffering`.
  harness.runtimeState.intendedPlayState = "buffering";
  harness.runtimeState.programmaticApplySignature = {
    url: sharedVideo.url,
    playState: "buffering",
    currentTime: 40,
    playbackRate: 1,
  };
  harness.runtimeState.programmaticApplyAt = 20_000;
  harness.runtimeState.programmaticApplyUntil = 20_700;
  harness.runtimeState.programmaticApplyScope = "all";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_100);

  await harness.controller.broadcastPlayback(video, "canplay");

  assert.deepEqual(harness.runtimeMessages, []);
});

test("sync controller suppresses local end-pause broadcasts from non-sharer autoplay guard", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: true,
    readyState: 4,
    currentTime: 119.7,
    duration: 120,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.activeRoomCode = "ROOM01";
  harness.runtimeState.activeSharedUrl = sharedVideo.url;
  harness.runtimeState.localMemberId = "member-2";
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.lastForcedPauseAt = 20_000;
  harness.runtimeState.suppressedLocalEndPauseUrl = sharedVideo.url;
  harness.runtimeState.suppressedLocalEndPauseUntil = 21_500;
  harness.setNow(20_100);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 0);
  assert.equal(
    harness.debugLogs.some((message) =>
      message.includes("result=local-end-pause-suppress"),
    ),
    true,
  );
});

test("sync controller tags broadcast with userInitiated:true on a fresh user pause", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: true,
    readyState: 4,
    currentTime: 40,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.intendedPlayState = "paused";
  // Fresh user pause gesture: postdates lastForcedPauseAt and well within
  // the gesture grace window.
  harness.runtimeState.lastUserGestureAt = 20_350;
  harness.runtimeState.lastForcedPauseAt = 0;
  harness.runtimeState.lastExplicitUserAction = {
    kind: "pause",
    at: 20_350,
  };
  harness.runtimeState.pauseStartedAt = 20_350;
  harness.runtimeState.pauseClassifiedAsBuffer = false;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 20_400,
    debugLog: (message) => harness.debugLogs.push(message),
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      harness.runtimeMessages.push({
        type: "content:playback-update",
        payload,
      });
      return null;
    },
    requestRoomStateHydration: async () => null,
    getVideoElement: () => video,
    getCurrentPlaybackVideo: async () => sharedVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 1);
  const payload = (
    harness.runtimeMessages[0] as {
      payload: { playState: string; userInitiated?: boolean };
    }
  ).payload;
  assert.equal(payload.playState, "paused");
  assert.equal(payload.userInitiated, true);
});

test("sync controller omits userInitiated when a pause is buffer-induced", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: true,
    readyState: 4,
    currentTime: 40,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.pauseStartedAt = 20_000;
  // Mark this pause as buffer-induced: there's no recent user gesture and
  // pauseClassifiedAsBuffer is true → getBroadcastPlayState yields buffering.
  harness.runtimeState.pauseClassifiedAsBuffer = true;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 20_400,
    debugLog: (message) => harness.debugLogs.push(message),
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      harness.runtimeMessages.push({
        type: "content:playback-update",
        payload,
      });
      return null;
    },
    requestRoomStateHydration: async () => null,
    getVideoElement: () => video,
    getCurrentPlaybackVideo: async () => sharedVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 1);
  const payload = (
    harness.runtimeMessages[0] as {
      payload: { playState: string; userInitiated?: boolean };
    }
  ).payload;
  assert.equal(payload.playState, "buffering");
  assert.equal(payload.userInitiated, undefined);
});

test("sync controller omits userInitiated on buffer-pause upgrade re-broadcast", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: true,
    readyState: 4,
    currentTime: 40,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.pauseStartedAt = 20_000;
  harness.runtimeState.pauseClassifiedAsBuffer = false; // already upgraded
  // Original gesture, if any, is way past the gesture grace window — the
  // re-broadcast must not be mistaken for a fresh user pause.
  harness.runtimeState.lastExplicitUserAction = {
    kind: "pause",
    at: 19_900,
  };
  harness.runtimeState.lastUserGestureAt = 19_900;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 21_700,
    debugLog: (message) => harness.debugLogs.push(message),
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      harness.runtimeMessages.push({
        type: "content:playback-update",
        payload,
      });
      return null;
    },
    requestRoomStateHydration: async () => null,
    getVideoElement: () => video,
    getCurrentPlaybackVideo: async () => sharedVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 1);
  const payload = (
    harness.runtimeMessages[0] as {
      payload: { playState: string; userInitiated?: boolean };
    }
  ).payload;
  assert.equal(payload.playState, "paused");
  assert.equal(payload.userInitiated, undefined);
});

test("sync controller keeps non-shared authorization on reset while still on that local video", () => {
  const harness = createControllerHarness();
  const localUrl = "https://www.bilibili.com/video/BVlocal?p=1";
  harness.setSharedVideo({
    videoId: "BVlocal:p1",
    url: localUrl,
    title: "Local Video",
  });
  harness.runtimeState.explicitNonSharedPlaybackUrl = localUrl;
  harness.runtimeState.nonSharerAutoplayHoldUrl = localUrl;

  // A remote member switches the room's shared video while the user is still
  // watching their manually-started local video. Its authorization must survive,
  // otherwise the periodic load-pause guard would re-pause an active local watch.
  harness.controller.resetPlaybackSyncState("shared url changed");

  assert.equal(harness.runtimeState.explicitNonSharedPlaybackUrl, localUrl);
});

test("sync controller clears non-shared authorization on reset when no longer on that video", () => {
  const harness = createControllerHarness();
  harness.setSharedVideo({
    videoId: "BVcurrent:p1",
    url: "https://www.bilibili.com/video/BVcurrent?p=1",
    title: "Current Video",
  });
  // The user left the previously-authorized local video, so the stale
  // authorization for a different URL is cleared by the reset.
  harness.runtimeState.explicitNonSharedPlaybackUrl =
    "https://www.bilibili.com/video/BVother?p=1";
  harness.runtimeState.nonSharerAutoplayHoldUrl =
    "https://www.bilibili.com/video/BVother?p=1";

  harness.controller.resetPlaybackSyncState("shared url changed");

  assert.equal(harness.runtimeState.explicitNonSharedPlaybackUrl, null);
  assert.equal(harness.runtimeState.nonSharerAutoplayHoldUrl, null);
});

test("sync controller abandons a rate-only catch-up to broadcast a real stall with the base rate", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    readyState: 4,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  try {
    // A medium drift registers a pure rate-only catch-up (rate bumped to 1.16)
    // and arms the remote-follow window by following the remote playing state.
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 24.8,
        playState: "playing",
        playbackRate: 1,
      }),
    );
    assert.ok(Math.abs(video.playbackRate - 1.16) < 0.001);

    // A genuine stall interrupts the catch-up after the 700ms programmatic
    // window (so it is not mistaken for the rate-apply echo) but well within the
    // ~5s relative-drift window and the 3s remote-follow window.
    harness.setNow(21_000);
    video.readyState = 2;
    await harness.controller.broadcastPlayback(video, "waiting");

    assert.equal(harness.runtimeMessages.length, 1);
    const payload = (
      harness.runtimeMessages[0] as {
        payload: { playState: string; playbackRate: number };
      }
    ).payload;
    // The real buffering reaches peers, carrying the base rate (not 1.12), and
    // the catch-up is abandoned (rate restored, no rate-suppress).
    assert.equal(payload.playState, "buffering");
    assert.ok(
      Math.abs(payload.playbackRate - 1) < 0.001,
      `expected base rate in payload, got ${payload.playbackRate}`,
    );
    assert.ok(Math.abs(video.playbackRate - 1) < 0.001);
    assert.equal(
      harness.debugLogs.some((message) =>
        message.includes("Abandoned rate-only catch-up"),
      ),
      true,
    );
    assert.equal(harness.runtimeState.softApplyCooldownUntil, 0);
  } finally {
    windowHarness.restore();
  }
});

test("programmatic apply signature stores the normalized url for mismatched (festival) shares", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  // A festival/watchlater-style share whose raw url normalizes to /video/...
  const rawUrl = "https://www.bilibili.com/festival/x?bvid=BV1xx411c7mD&cid=2";
  const normalizedUrl = "https://www.bilibili.com/video/BV1xx411c7mD";
  const normalizeUrl = (url: string | undefined | null) =>
    url == null
      ? null
      : url.includes("bvid=BV1xx411c7mD")
        ? normalizedUrl
        : url;
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: rawUrl,
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    readyState: 4,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 20_000,
    debugLog: (message) => harness.debugLogs.push(message),
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      harness.runtimeMessages.push({
        type: "content:playback-update",
        payload,
      });
      return null;
    },
    requestRoomStateHydration: async () => null,
    getVideoElement: () => video,
    getCurrentPlaybackVideo: async () => sharedVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  try {
    await harness.controller.applyRoomState({
      roomCode: "ROOM01",
      sharedVideo,
      playback: {
        url: rawUrl,
        currentTime: 24.8,
        playState: "playing",
        playbackRate: 1,
        updatedAt: 1,
        serverTime: 19_900,
        actorId: "remote-member",
        seq: 10,
      },
      members: [],
    });

    // The armed signature must carry the normalized url, so our own programmatic
    // rate/seek echoes are not misclassified as genuine user actions.
    assert.equal(
      harness.runtimeState.programmaticApplySignature?.url,
      normalizedUrl,
    );
  } finally {
    windowHarness.restore();
  }
});

async function startContinuousPlayback() {
  const harness = createControllerHarness();
  const shared = createRoomState().sharedVideo;
  harness.setSharedVideo(shared);
  harness.setCurrentPlaybackVideo(shared);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.playbackPhase = "resolving";
  const video = createVideo({ duration: 2000 });
  harness.setVideoElement(video);
  async function receive(
    seq: number,
    elapsedMs: number,
    local: number,
    target: number,
    overrides: Partial<PlaybackState> = {},
  ) {
    harness.setNow(20_000 + elapsedMs);
    video.currentTime = local;
    await harness.controller.applyRoomState(
      createRoomState({
        seq,
        serverTime: WIRE_UPDATED_AT + seq,
        currentTime: target,
        ...overrides,
      }),
    );
  }
  await receive(1, -2_125, 22, 22);
  return { ...harness, video, receive };
}

test("transient playback drift does not rewind before a queued correction arrives", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive, runtimeState } = await startContinuousPlayback();
  await receive(513, 0, 1605.24, 1604.09);
  assert.equal(video.currentTime, 1605.24);
  assert.equal(video.playbackRate, 1);
  assert.equal(runtimeState.pendingPlaybackApplication, null);
  assert.equal(runtimeState.remoteFollowPlayingUntil, 23_000);
  await receive(515, 143, 1605.383, 1605.73);
  assert.equal(video.currentTime, 1605.383);
  assert.equal(video.playbackRate, 1);
});

test("transient playback drift does not start a rate oscillation", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  for (const [seq, elapsed, target] of [
    [448, 0, 1686.43],
    [449, 1541, 1688.55],
    [450, 3709, 1690.68],
    [451, 5846, 1692.8],
  ]) {
    const local = 1686.9 + elapsed / 1000;
    await receive(seq, elapsed, local, target);
    assert.equal(video.playbackRate, 1);
    assert.equal(video.currentTime, local);
  }
});

test("transient playback drift cannot tear down a running correction", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive, debugLogs } = await startContinuousPlayback();
  await receive(2, 0, 24, 24.8);
  assert.equal(video.playbackRate, 1.16);
  await receive(3, 1500, 25.74, 24.9);
  assert.equal(video.playbackRate, 1.16);
  assert.ok(!debugLogs.some((line) => line.includes("target-shifted")));
  await receive(4, 3000, 27.48, 27.8);
  assert.ok(video.playbackRate > 1 && video.playbackRate < 1.16);
});

test("drift confirmation requires a fresh, independent observation and uses the latest target", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  await receive(2, 0, 24, 22.6);
  await receive(3, 9, 24.009, 22.609);
  assert.equal(video.currentTime, 24.009);
  // A member delta redelivers the same snapshot, extrapolated to now.
  await receive(3, 1500, 25.5, 24.1);
  assert.equal(video.currentTime, 25.5);
  await receive(4, 2125, 26.125, 24.72);
  assert.equal(video.currentTime, 24.72);
});

test("alternating senders can confirm the same sustained lead without sharing sequence numbers", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  await receive(12, 0, 24, 23.3);
  await receive(1, 1500, 25.5, 24.8, { actorId: "peer" });
  assert.equal(video.playbackRate, 1);
  await receive(13, 3000, 27, 26.3);
  assert.equal(video.playbackRate, 0.84);
});

test("alternating senders on conflicting timelines cannot trigger a fallback seek", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  await receive(2, 0, 24, 22.6);
  await receive(3, 1500, 25.5, 23.5, { actorId: "peer" });
  await receive(4, 3000, 27, 25.6);
  assert.equal(video.currentTime, 27);
  assert.equal(video.playbackRate, 1);
});

test("drift confirmation drops expired observations and separates senders", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  await receive(2, 0, 24, 23.3);
  await receive(3, 5001, 29.001, 28.301);
  assert.equal(video.playbackRate, 1);
  await receive(4, 7000, 31, 30.3, { actorId: "peer" });
  assert.equal(video.playbackRate, 1);
  await receive(5, 9000, 33, 32.3, { actorId: "peer" });
  assert.equal(video.playbackRate, 0.84);
  // Ordinary convergence of a confirmed slowdown does not need reconfirmation.
  await receive(6, 11_000, 34.68, 34.3, { actorId: "peer" });
  assert.ok(video.playbackRate > 0.84 && video.playbackRate < 1);
});

test("drift confirmation rejects a growing timeline jump but allows persistent jitter to settle", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  await receive(443, 0, 1676.68, 1676.13);
  await receive(444, 3187, 1679.867, 1677.93);
  assert.equal(video.currentTime, 1679.867);
  assert.equal(video.playbackRate, 1);
  await receive(445, 5300, 1681.98, 1679.65);
  assert.equal(video.currentTime, 1681.98);
  await receive(446, 7400, 1684.08, 1683.38);
  assert.equal(video.playbackRate, 0.84);
});

test("drift confirmation forgets a recovered lead and projects at the room's rate", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  await receive(2, 0, 24, 24, {
    playbackRate: 2,
    syncIntent: "explicit-ratechange",
  });
  await receive(3, 2000, 28, 27, { playbackRate: 2 });
  await receive(4, 2300, 28.6, 28.6, { playbackRate: 2 });
  await receive(5, 4000, 32, 31, { playbackRate: 2 });
  assert.equal(video.playbackRate, 2);
  await receive(6, 6000, 36, 35, { playbackRate: 2 });
  assert.ok(video.playbackRate < 2);
});

test("periodic downlink backlogs cannot rewind continuous playback", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive, runtimeState } = await startContinuousPlayback();
  let seq = 2;
  for (const [cycle, lag] of [2750, 3200, 2750].entries()) {
    // Three heartbeats can keep their normal spacing in the queue. When
    // it drains, the next heartbeat arrives alongside the last delayed one.
    let arrival = 0;
    for (const sent of [0, 2125, 4250, 6375, 8500]) {
      arrival = Math.max(arrival, sent + (sent < 4450 ? lag : 0));
      const start = cycle * 10500;
      const local = 24 + (start + arrival) / 1000;
      await receive(seq++, start + arrival, local, 24 + (start + sent) / 1000);
      assert.equal(video.currentTime, local);
      assert.equal(video.playbackRate, 1);
    }
    assert.equal(runtimeState.pendingPlaybackDrift, null);
  }
});

test("half-speed playback tolerates the same downlink backlog", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  await receive(2, 0, 24, 24, {
    playbackRate: 0.5,
    syncIntent: "explicit-ratechange",
  });
  await receive(3, 5000, 26.5, 25, { playbackRate: 0.5 });
  await receive(4, 7000, 27.5, 26, { playbackRate: 0.5 });
  assert.equal(video.currentTime, 27.5);
  await receive(5, 7100, 27.55, 27.55, { playbackRate: 0.5 });
  assert.equal(video.playbackRate, 0.5);
});

test("a sustained large lead converges to a fresh target, but a backward seek applies immediately", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive } = await startContinuousPlayback();
  for (const [index, elapsed] of [0, 2125, 4250, 6375].entries()) {
    const local = 24 + elapsed / 1000;
    const target = local - 3;
    await receive(index + 2, elapsed, local, target);
    assert.equal(video.currentTime, elapsed < 5000 ? local : target);
  }
  await receive(6, 8500, 29.5, 26.5);
  assert.equal(video.currentTime, 29.5);
  await receive(7, 8600, 29.6, 10, { syncIntent: "explicit-seek" });
  assert.equal(video.currentTime, 10);
});

test("drift confirmation never blocks controls, hydration or forward catch-up", async (t) => {
  t.after(installWindowStub().restore);
  const { video, receive, runtimeState } = await startContinuousPlayback();
  await receive(2, 0, 24, 22.6);
  await receive(3, 100, 24.1, 22.7, { syncIntent: "explicit-seek" });
  assert.equal(video.currentTime, 22.7);
  await receive(4, 2000, 24.6, 23.2, { playState: "paused" });
  assert.equal(video.currentTime, 23.2);
  await receive(5, 3000, 23.2, 21.8);
  assert.equal(video.currentTime, 21.8);
  runtimeState.playbackPhase = "loading";
  await receive(6, 5000, 23.8, 22.4);
  assert.equal(video.currentTime, 22.4);
  await receive(7, 7000, 24.4, 25.8);
  assert.equal(video.currentTime, 25.8);
});

test("sync controller converges a catch-up instead of stopping at the ignore threshold", async () => {
  const windowHarness = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 24,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  try {
    // Drift 0.8s crosses the 0.45s threshold and starts a rate-only catch-up.
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 10,
        serverTime: 19_900,
        currentTime: 24.8,
        playState: "playing",
        playbackRate: 1,
      }),
    );
    assert.ok(Math.abs(video.playbackRate - 1.16) < 0.001);

    // A routine heartbeat 3s later. The peer advanced 3s; the local head
    // advanced 3s at the elevated 1.16x, so the remaining drift is 0.32s —
    // just under the threshold that started the catch-up.
    harness.setNow(23_000);
    video.currentTime = 27.48;
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 11,
        serverTime: 22_900,
        currentTime: 27.8,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    // Previously this heartbeat killed the catch-up twice over: the frozen
    // snapshot made it look like a 3s jump (`target-shifted`), and the `ignore`
    // reconcile wrote the base rate back. Both left the 0.32s residual forever.
    assert.equal(
      harness.debugLogs.some((message) => message.includes("target-shifted")),
      false,
    );
    assert.ok(video.playbackRate > 1.01);

    // Once the drift really is closed the catch-up ends and the base rate is
    // restored — the hysteresis lowers the floor, it does not remove it.
    harness.setNow(26_000);
    video.currentTime = 29.78;
    await harness.controller.applyRoomState(
      createRoomState({
        actorId: "remote-member",
        seq: 12,
        serverTime: 25_900,
        currentTime: 29.8,
        playState: "playing",
        playbackRate: 1,
      }),
    );

    assert.ok(Math.abs(video.playbackRate - 1) < 0.001);
  } finally {
    windowHarness.restore();
  }
});

function createDedupeHarness(debounceMs = 0) {
  const harness = createControllerHarness(debounceMs);
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedUrl = sharedVideo.url;
  harness.runtimeState.intendedPlayState = "paused";
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setNow(20_000);
  const video = createVideo({ paused: true, currentTime: 511.94 });
  harness.setVideoElement(video);
  return { harness, video, sharedVideo };
}

/** The room echoing our own state back — the only real delivery acknowledgement. */
async function echoOwnState(
  harness: ReturnType<typeof createControllerHarness>,
  overrides: Partial<PlaybackState> = {},
) {
  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "local-member",
      seq: 1,
      serverTime: 19_900,
      currentTime: 511.94,
      playState: "paused",
      playbackRate: 1,
      ...overrides,
    }),
  );
}

function createScrubHarness(playing = false, debounceMs = 0) {
  const { harness, video, sharedVideo } = createDedupeHarness(debounceMs);
  const state = harness.runtimeState;
  state.activeRoomCode = "ROOM01";
  video.paused = !playing;
  state.intendedPlayState = state.explicitSeekOriginPlayState = playing
    ? "playing"
    : "paused";
  const sent: PlaybackState[] = [];
  harness.setSendPlaybackUpdateOverride(async (payload) => {
    sent.push(payload);
    return { ok: true };
  });
  const seek = async (time: number) => {
    state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
    video.currentTime = time;
    await harness.controller.broadcastPlayback(video, "seeking");
    if (playing) await harness.controller.broadcastPlayback(video, "waiting");
    for (const source of ["seeked", "canplay"] as const)
      await harness.controller.broadcastPlayback(video, source);
    if (playing) await harness.controller.broadcastPlayback(video, "playing");
  };
  const timers = installWindowStub();
  const flush = async () => {
    // Run even cancelled callbacks to exercise the generation/identity check.
    for (const callback of timers.scheduled.splice(0)) callback();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return { harness, state, sharedVideo, sent, video, seek, flush, timers };
}

for (const source of ["waiting", "stalled"] as const) {
  test(
    "a delayed sequence cannot split a playing seek and its " +
      source +
      " echo",
    async (t) => {
      const { harness, state, video, sent, timers } = createScrubHarness(true);
      t.after(timers.restore);
      harness.controller.setPlayerPointer({ video, moved: true, seek: null });
      state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
      const replies: Array<() => void> = [];
      harness.setReserve(
        () =>
          new Promise((resolve) => {
            const seq = replies.length + 1;
            replies.push(() => resolve(seq));
          }),
      );
      const seek = harness.controller.broadcastPlayback(video, "seeking");
      const echo = harness.controller.broadcastPlayback(video, source);
      const position = video.currentTime;
      await new Promise<void>((done) => setImmediate(done));
      for (const reply of replies) {
        video.currentTime += 0.001;
        reply();
        await new Promise<void>((done) => setImmediate(done));
      }
      await Promise.all([seek, echo]);
      assert.deepEqual(
        sent.map((p) => [p.currentTime, p.syncIntent]),
        [[position, "explicit-seek"]],
      );
      assert.equal(replies.length, 1);
    },
  );
}

test("an earlier reservation cannot number or confirm a newer held target", async (t) => {
  const { harness, state, video, sent, timers, flush } =
    createScrubHarness(true);
  t.after(timers.restore);
  const c = harness.controller;
  c.setPlayerPointer({ video, moved: true, seek: null });
  state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
  let release!: (seq: number) => void;
  harness.setReserve(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  video.currentTime = 5;
  const leading = c.broadcastPlayback(video, "seeking");
  await new Promise<void>((done) => setImmediate(done));
  video.currentTime = 20;
  await c.broadcastPlayback(video, "seeking");
  release(101);
  await leading;
  assert.equal(state.pendingLocalPlaybackOverride?.seq, null);
  await echoOwnState(harness, sent[0]);
  assert.equal(state.pendingLocalPlaybackOverride?.targetTime, 20);
  harness.setReserve(async () => 102);
  c.setPlayerPointer(null);
  await flush();
  assert.deepEqual(
    sent.map((p) => [p.seq, p.currentTime]),
    [
      [101, 5],
      [102, 20],
    ],
  );
});

test("a previous document's identical echo cannot suppress the first dispatch", async () => {
  const { harness, video } = createDedupeHarness();
  harness.setReserve(async () => 101);
  await echoOwnState(harness, { seq: 100 });
  await harness.controller.broadcastPlayback(video, "seeked");
  assert.equal(harness.runtimeMessages.length, 1);
});

test("a previous document's echo cannot acknowledge a new seek or cancel its retry", async (t) => {
  const { harness, state, sent, seek, flush, timers } = createScrubHarness();
  t.after(timers.restore);
  let seq = 100;
  harness.setReserve(async () => ++seq);
  await seek(20);
  assert.equal(sent[0].seq, 101);
  assert.equal(state.lastLocalPlaybackVersion?.seq, 101);
  await echoOwnState(harness, { ...sent[0], seq: 100, currentTime: 5 });
  assert.ok(state.pendingLocalPlaybackOverride);
  await flush();
  assert.equal(sent[1].currentTime, 20);
  assert.equal(state.pendingLocalPlaybackOverride?.seq, sent[1].seq);
  await echoOwnState(harness, sent[1]);
  assert.equal(state.pendingLocalPlaybackOverride, null);
  await flush();
  assert.equal(sent.length, 2);
});

test("an echo cancels a retry even while it waits for a sequence", async (t) => {
  const { harness, state, video, sent, timers } = createScrubHarness();
  t.after(timers.restore);
  state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
  await harness.controller.broadcastPlayback(video, "seeking");
  let release!: (seq: number) => void;
  harness.setReserve(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  timers.scheduled.at(-1)!();
  await new Promise<void>((done) => setImmediate(done));
  await echoOwnState(harness, sent[0]);
  release(2);
  await new Promise<void>((done) => setImmediate(done));
  assert.equal(sent.length, 1);
});

function roomStatusFor(
  harness: ReturnType<typeof createControllerHarness>,
  scheduleHydrationRetry: (delay?: number) => void = () => {},
) {
  return createRoomStateController({
    runtimeState: harness.runtimeState,
    toastState: createToastCoordinatorState(),
    toastPresenter: { resetMountTarget() {}, show() {}, pin() {} },
    getSharedVideo: () => null,
    normalizeUrl: (url) => url ?? null,
    debugLog() {},
    resetPlaybackDelivery: harness.controller.resetPlaybackDelivery,
    resetPlaybackSyncState: harness.controller.resetPlaybackSyncState,
    scheduleHydrationRetry,
    resetHydrationRetry() {},
  });
}

for (const cancel of [false, true]) {
  test(
    "a deferred pause preserves gesture admission while resolving a page" +
      (cancel ? " after a superseding frame" : ""),
    async (t) => {
      const h = createControllerHarness(250);
      const timers = installWindowStub();
      t.after(timers.restore);
      const video = createVideo({ paused: false, currentTime: 1 });
      const sample = (seq: number, playState: PlaybackState["playState"]) =>
        createRoomState({
          playState,
          currentTime: seq === 1 ? 1 : seq === 2 ? 3 : 18,
          seq,
          serverTime: seq,
        });
      const first = sample(1, "playing");
      const status = {
        roomCode: "ROOM01",
        memberId: "local-member",
        connected: true,
        rttMs: null,
      };
      h.setHydration(async () => ({ ok: true, ...status, roomState: first }));
      h.setVideoElement(video);
      h.setCurrentPlaybackVideo(first.sharedVideo);
      h.setSendPlaybackUpdateOverride(async () => ({ ok: true }));
      await h.controller.hydrateRoomState();
      h.setSharedVideo(first.sharedVideo);
      const state = h.runtimeState;
      assert.equal(state.playbackPhase, "resolving");
      await h.controller.applyRoomState(sample(2, "paused"));
      assert.ok(state.deferredRemotePausedState);
      if (cancel) {
        h.setSharedVideo(null);
        await h.controller.applyRoomState(sample(3, "playing"));
        assert.equal(state.deferredRemotePausedState, null);
        h.setSharedVideo(first.sharedVideo);
      }
      const retries: number[] = [];
      roomStatusFor(h, (delay) => retries.push(delay ?? 0)).handleSyncStatus(
        status,
      );
      assert.deepEqual(retries, cancel ? [150] : []);
      video.currentTime = 16;
      state.lastUserGestureAt = state.lastUserGestureInPlayerAt = 10_000;
      state.lastExplicitUserAction = { kind: "seek", at: 10_000 };
      await h.controller.broadcastPlayback(video, "seeking");
      assert.ok(h.runtimeMessages.length > 0);
      assert.equal(state.pendingLocalPlaybackOverride?.targetTime, 16);
    },
  );
}

test("starting an empty room preserves local playback without sending pre-join actions", async () => {
  const h = createControllerHarness();
  const shared = createRoomState().sharedVideo;
  let pauses = 0;
  const video = createVideo({
    paused: false,
    playbackRate: 1.25,
    pause() {
      pauses++;
    },
  });
  h.setCurrentPlaybackVideo(shared);
  h.setSharedVideo(shared);
  h.setVideoElement(video);
  h.setHydration(async () => ({ ok: false, roomCode: null, memberId: null }));
  await h.controller.hydrateRoomState();
  let reservations = 0;
  h.setReserve(async () => ++reservations);
  await h.controller.broadcastPlayback(video, "playing");
  assert.equal(reservations, 0);
  assert.equal(h.runtimeMessages.length, 0);
  h.setNow(35_000);
  const roomState = {
    roomCode: "ROOM01",
    members: [],
    sharedVideo: null,
    playback: null,
  };
  h.setHydration(async () => ({
    ok: true,
    roomCode: "ROOM01",
    memberId: "one",
    roomState,
  }));
  await h.controller.hydrateRoomState();
  assert.equal(pauses, 0);
  assert.equal(h.runtimeState.intendedPlayState, "playing");
});

test("leaving the room keeps local pause and rate changes local", async () => {
  const h = createControllerHarness();
  const page = createRoomState().sharedVideo;
  const video = createVideo({ paused: false });
  h.setSharedVideo(page);
  h.setCurrentPlaybackVideo(page);
  h.setVideoElement(video);
  const room = roomStatusFor(h);
  room.handleSyncStatus({
    roomCode: "ROOM01",
    memberId: "one",
    connected: true,
    rttMs: null,
  });
  room.handleSyncStatus({
    roomCode: null,
    memberId: null,
    connected: false,
    rttMs: null,
  });
  await h.controller.broadcastPlayback(video, "playing");
  assert.equal(h.runtimeState.intendedPlayState, "playing");
  video.paused = true;
  video.playbackRate = 1.25;
  await h.controller.broadcastPlayback(video, "pause");
  await h.controller.broadcastPlayback(video, "ratechange");
  assert.equal(h.runtimeState.intendedPlayState, "paused");
  assert.equal(h.runtimeState.intendedPlaybackRate, 1.25);
  assert.equal(h.runtimeState.pendingLocalIntent, null);
  assert.equal(h.runtimeMessages.length, 0);
});

test("a second startup pause remains subject to flicker filtering without implying a reconnect", async (t) => {
  const timers = installWindowStub();
  t.after(timers.restore);
  const h = createControllerHarness(250);
  const state = h.runtimeState;
  state.localMemberId = "local-member";
  state.activeRoomCode = "ROOM01";
  const video = createVideo({ paused: false, currentTime: 10 });
  const sample = (seq: number) =>
    createRoomState({
      currentTime: 10,
      playState: "paused",
      seq,
      serverTime: seq,
    });
  state.activeSharedUrl = sample(1).sharedVideo?.url ?? null;
  h.setVideoElement(video);
  h.setSharedVideo(sample(1).sharedVideo);
  await h.controller.applyRoomState(sample(1));
  assert.equal(state.deferredRemotePausedState?.playback?.seq, 1);
  await h.controller.applyRoomState(sample(2));
  assert.equal(state.deferredRemotePausedState?.playback?.seq, 2);
  await h.controller.applyRoomState(
    createRoomState({
      currentTime: 10,
      playState: "playing",
      seq: 3,
      serverTime: 3,
    }),
  );
  assert.equal(state.deferredRemotePausedState, null);
  assert.equal(video.paused, false);
});

test("a completed hydration continuation cannot reopen playback across a disconnect", async (t) => {
  const { harness, state, video, sent, timers } = createScrubHarness();
  t.after(timers.restore);
  const status = { roomCode: "ROOM01", memberId: "local-member", rttMs: null };
  const room = roomStatusFor(harness);
  const snapshot = createRoomState({
    currentTime: 10,
    playState: "paused",
    syncIntent: "explicit-seek",
  });
  await harness.controller.applyRoomState(snapshot);
  harness.setHydration(async () => ({
    roomState: snapshot,
    ok: true,
    ...status,
  }));
  const reading = harness.controller.hydrateRoomState();
  await Promise.resolve();
  room.handleSyncStatus({ ...status, connected: false });
  await reading;
  room.handleSyncStatus({ ...status, connected: true });
  harness.setNow(21_000);
  state.lastUserGestureAt = 21_000;
  state.lastExplicitUserAction = { kind: "seek", at: 21_000 };
  video.currentTime = 15;
  await harness.controller.broadcastPlayback(video, "seeking");
  assert.equal(sent.length, 0);
  await harness.controller.applyRoomState(snapshot);
  assert.equal(video.currentTime, 10);
});

test("an offline seek cannot hide the paused snapshot on same-room rejoin", async (t) => {
  const { harness, state, video, seek, flush, timers, sent } =
    createScrubHarness();
  t.after(timers.restore);
  const room = roomStatusFor(harness);
  const status = { roomCode: "ROOM01", memberId: "local-member", rttMs: null };
  const paused = createRoomState({
    currentTime: 10,
    playState: "paused",
    syncIntent: "explicit-seek",
  });
  await harness.controller.applyRoomState(paused);
  assert.equal(video.currentTime, 10);
  harness.setNow(22_000);
  state.lastExplicitUserAction = { kind: "seek", at: 22_000 };
  video.currentTime = 15;
  await harness.controller.broadcastPlayback(video, "seeking");
  assert.ok(state.pendingLocalPlaybackOverride);
  room.handleSyncStatus({ ...status, connected: true });
  assert.ok(
    state.pendingLocalPlaybackOverride,
    "a status refresh is not a disconnect",
  );
  const before = sent.length;
  room.handleSyncStatus({ ...status, connected: false });
  await seek(5);
  room.handleSyncStatus({ ...status, connected: true });
  await flush();
  assert.equal(
    sent.length,
    before,
    "offline gestures and prior retries must not be replayed",
  );
  assert.equal(state.pendingLocalPlaybackOverride, null);
  assert.equal(state.lastLocalPlaybackVersion, null);
  // A paused room can send exactly the same version again. It must still apply.
  await harness.controller.applyRoomState(paused);
  assert.equal(video.currentTime, 10);
});

for (const coalesced of [false, true]) {
  test(
    "a rejected attempt that blocked the only pause refreshes the latest state" +
      (coalesced ? " after a second target is coalesced" : ""),
    async (t) => {
      const { harness, video, state, flush, timers } = createScrubHarness();
      t.after(timers.restore);
      let finish!: () => void;
      let reads = 0;
      harness.setSendPlaybackUpdateOverride(
        () =>
          new Promise((resolve) => {
            finish = () => resolve({ ok: false });
          }),
      );
      const paused = createRoomState({
        currentTime: 10,
        playState: "paused",
        userInitiated: true,
      });
      harness.setHydration(async () => {
        reads++;
        return {
          ok: true,
          roomCode: "ROOM01",
          memberId: "local-member",
          roomState: createRoomState({
            currentTime: 20,
            playState: "paused",
            seq: 3,
            serverTime: 3,
          }),
        };
      });
      state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
      video.currentTime = 5;
      const pending = harness.controller.broadcastPlayback(video, "seeking");
      await new Promise<void>((resolve) => setImmediate(resolve));
      await harness.controller.applyRoomState(paused);
      assert.equal(video.currentTime, 5);
      if (coalesced) {
        video.currentTime = 15;
        await harness.controller.broadcastPlayback(video, "seeked");
        harness.setReserve(async () => null);
      }
      finish();
      await pending;
      await flush();
      if (coalesced) await flush();
      assert.equal(reads, 1);
      assert.equal(video.currentTime, 20);
    },
  );
}

test("a rejected repeat preserves a previously forwarded pause and its original deadline", async () => {
  const { harness, video } = createDedupeHarness();
  const state = harness.runtimeState;
  harness.setSendPlaybackUpdateOverride(async (p) => ({ ok: p.seq === 1 }));
  await harness.controller.broadcastPlayback(video, "pause");
  harness.setNow(20_120);
  await harness.controller.broadcastPlayback(video, "pause");
  assert.equal(state.lastLocalIntentPlayState, "paused");
  assert.equal(state.lastLocalIntentAt, 20_000);
  assert.equal(state.lastLocalPlaybackVersion?.seq, 1);
});

test("a closed extension port cannot leave unsent seeks behind", async (t) => {
  const { harness, video, state, timers, flush } = createScrubHarness();
  t.after(timers.restore);
  const unavailable = async () => {
    throw new Error("Port closed");
  };
  harness.setSendPlaybackUpdateOverride(unavailable);
  state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
  await harness.controller.broadcastPlayback(video, "seeking");
  assert.equal(state.pendingLocalPlaybackOverride, null);
  harness.setReserve(unavailable);
  video.currentTime = 22;
  await harness.controller.broadcastPlayback(video, "seeking");
  await flush();
  assert.equal(state.pendingLocalPlaybackOverride, null);
  assert.equal(harness.runtimeMessages.length, 1);
});

test("an unchanged self pause completes rejoin and permits the next gesture", async (t) => {
  const { harness, state, video, timers, sent } = createScrubHarness();
  t.after(timers.restore);
  establishPlayback(state);
  state.activeSharedByMemberId = "other";
  video.currentTime = 10;
  const room = roomStatusFor(harness);
  const status = { roomCode: "ROOM01", memberId: "local-member", rttMs: null };
  room.handleSyncStatus({ ...status, connected: false });
  room.handleSyncStatus({ ...status, connected: true });
  const snapshot = createRoomState({
    actorId: "local-member",
    currentTime: 10,
    playState: "paused",
  });
  if (snapshot.sharedVideo) snapshot.sharedVideo.sharedByMemberId = "other";
  await harness.controller.applyRoomState(snapshot);
  assert.equal(state.playbackPhase, "ready");
  harness.setNow(26_000);
  state.lastExplicitUserAction = { kind: "seek", at: 26_000 };
  video.currentTime = 20;
  await harness.controller.broadcastPlayback(video, "seeking");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].currentTime, 20);
});

test("an online pause is protected while the worker reply is in flight", async () => {
  const { harness, video } = createDedupeHarness();
  let finish!: () => void;
  let plays = 0;
  video.currentTime = 10;
  video.play = async () => {
    plays++;
    video.paused = false;
  };
  harness.setSendPlaybackUpdateOverride(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ ok: true });
      }),
  );
  const pending = harness.controller.broadcastPlayback(video, "pause");
  await new Promise<void>((resolve) => setImmediate(resolve));
  harness.setNow(20_010);
  await harness.controller.applyRoomState(
    createRoomState({ currentTime: 10, playState: "playing" }),
  );
  finish();
  await pending;
  await echoOwnState(harness, { currentTime: 10, playState: "paused" });
  assert.equal(plays, 0);
  assert.equal(video.paused, true);
});

for (const readyState of [0, 1, 4]) {
  test(
    "a paused player publishes no old position on canplay from readyState " +
      readyState,
    async (t) => {
      const { harness, state, video, timers, sent, flush } = createScrubHarness(
        false,
        250,
      );
      t.after(timers.restore);
      video.currentTime = 0;
      video.readyState = readyState;
      establishPlayback(state);
      const pause = (seq: number, position: number) =>
        harness.controller.applyRoomState(
          createRoomState({
            playState: "paused",
            currentTime: position,
            seq,
            serverTime: 1000 + seq,
            syncIntent: "explicit-seek",
          }),
        );
      await pause(1, 0);
      await flush();
      // The initial echo guard has expired. Metadata/canplay can arrive in
      // between the second remote seek and a transient pause's debounce.
      harness.setNow(22_000);
      await pause(2, 5);
      harness.setNow(22_100);
      await pause(3, 10);
      video.readyState = 4;
      harness.setNow(22_130);
      harness.controller.applyPendingPlaybackApplication(video);
      await harness.controller.broadcastPlayback(video, "canplay");
      harness.setNow(22_250);
      await harness.controller.broadcastPlayback(video, "canplay");
      assert.deepEqual(
        sent.map((p) => p.currentTime),
        [],
      );
      assert.equal(video.currentTime, 10);
      await flush();
      assert.equal(video.currentTime, 10);
    },
  );
}

test("the first play after a reconnect can follow a paused baseline immediately", async (t) => {
  const { harness, state, video, sent, timers, flush } = createScrubHarness(
    false,
    250,
  );
  t.after(timers.restore);
  const room = roomStatusFor(harness);
  const status = { roomCode: "ROOM01", memberId: "local-member", rttMs: null };
  establishPlayback(state);
  video.currentTime = 5;
  room.handleSyncStatus({ ...status, connected: false });
  room.handleSyncStatus({ ...status, connected: true });
  await harness.controller.applyRoomState(
    createRoomState({
      currentTime: 5,
      playState: "paused",
      syncIntent: "explicit-seek",
      actorId: "other-member",
    }),
  );
  // The user sees the restored room and clicks before an ordinary peer
  // pause would have passed the flicker filter.
  harness.setNow(20_100);
  state.lastUserGestureAt = state.lastUserGestureInPlayerAt = 20_100;
  state.lastExplicitUserAction = { kind: "play", at: 20_100 };
  state.lastExplicitPlaybackAction = { playState: "playing", at: 20_100 };
  video.paused = false;
  await harness.controller.broadcastPlayback(video, "play");
  assert.equal(sent[0]?.playState, "playing");
  await flush();
  assert.equal(video.paused, false);
  assert.equal(state.playbackPhase, "ready");
});

test("a restored pause cannot borrow an offline gesture to authorize autoplay", async (t) => {
  const { harness, state, video, sent, timers, flush } = createScrubHarness(
    false,
    250,
  );
  t.after(timers.restore);
  const room = roomStatusFor(harness);
  const status = { roomCode: "ROOM01", memberId: "local-member", rttMs: null };
  establishPlayback(state);
  video.currentTime = 5;
  video.pause = () => {
    video.paused = true;
  };
  room.handleSyncStatus({ ...status, connected: false });
  state.lastUserGestureAt = state.lastUserGestureInPlayerAt = 19_900;
  state.lastExplicitUserAction = { kind: "seek", at: 19_900 };
  room.handleSyncStatus({ ...status, connected: true });
  await harness.controller.applyRoomState(
    createRoomState({
      currentTime: 5,
      playState: "paused",
      syncIntent: "explicit-seek",
    }),
  );
  assert.equal(state.lastUserGestureAt, 19_900, "navigation retains its veto");
  assert.equal(state.playbackPhase, "ready");
  harness.setNow(20_110);
  video.paused = false;
  await harness.controller.broadcastPlayback(video, "playing");
  await flush();
  assert.equal(sent.length, 0);
  assert.equal(video.paused, true);
});

test("a quick rejoin waits for the first applied pause without resetting navigation or autoplay", async (t) => {
  const { harness, state, video, sent, timers, flush } = createScrubHarness(
    false,
    250,
  );
  t.after(timers.restore);
  const room = roomStatusFor(harness);
  const status = { roomCode: "ROOM01", memberId: "local-member", rttMs: null };
  establishPlayback(state);
  state.postNavigationAnchorSharedUrl = state.activeSharedUrl;
  state.sharedVideoNaturalEndUrl = state.activeSharedUrl;
  state.sharedVideoNaturalEndAt = 19_900;
  room.handleSyncStatus({ ...status, connected: false });
  assert.equal(state.postNavigationAnchorSharedUrl, state.activeSharedUrl);
  assert.equal(state.sharedVideoNaturalEndUrl, state.activeSharedUrl);
  assert.equal(state.sharedVideoNaturalEndAt, 19_900);
  state.postNavigationAnchorSharedUrl = null;
  state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
  video.currentTime = 5;
  room.handleSyncStatus({ ...status, connected: true });
  await harness.controller.broadcastPlayback(video, "seeking");
  await harness.controller.applyRoomState(
    createRoomState({
      currentTime: 10,
      playState: "paused",
      syncIntent: "explicit-seek",
    }),
  );
  assert.equal(video.currentTime, 10);
  await harness.controller.broadcastPlayback(video, "seeked");
  await flush();
  assert.equal(sent.length, 0);
  assert.equal(video.currentTime, 10);
  assert.equal(state.lastExplicitUserAction, null);
  assert.equal(state.playbackPhase, "ready");
});

test("a rejected seek releases its local override and retry before a remote pause", async (t) => {
  const { harness, state, video, flush, timers } = createScrubHarness();
  t.after(timers.restore);
  harness.setSendPlaybackUpdateOverride(async () => ({ ok: false }));
  state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
  video.currentTime = 5;
  await harness.controller.broadcastPlayback(video, "seeking");
  await flush();
  assert.equal(harness.runtimeMessages.length, 1);
  assert.equal(state.lastLocalPlaybackVersion, null);
  assert.equal(state.pendingLocalPlaybackOverride, null);
  await harness.controller.applyRoomState(
    createRoomState({
      currentTime: 10,
      playState: "paused",
      syncIntent: "explicit-seek",
    }),
  );
  assert.equal(video.currentTime, 10);
});

test("no sequence, no reply and negative replies cannot hold an unsent rate change", async () => {
  for (const failure of ["sequence", "reply", "rejected"]) {
    const { harness, video } = createDedupeHarness();
    const state = harness.runtimeState;
    state.activeRoomCode = "ROOM01";
    state.lastExplicitUserAction = { kind: "ratechange", at: 20_000 };
    video.playbackRate = 1.5;
    if (failure === "sequence") harness.setReserve(async () => null);
    if (failure === "rejected")
      harness.setSendPlaybackUpdateOverride(async () => ({ ok: false }));
    await harness.controller.broadcastPlayback(video, "ratechange");
    assert.equal(
      harness.runtimeMessages.length,
      failure === "sequence" ? 0 : 1,
    );
    assert.equal(state.pendingLocalPlaybackOverride, null, failure);
    assert.equal(state.lastLocalPlaybackVersion, null, failure);
  }
});

test("a failed reservation for the trailing seek cannot protect a target that never left the page", async (t) => {
  const { harness, state, video, seek, flush, timers, sent } =
    createScrubHarness();
  t.after(timers.restore);
  await seek(5);
  await seek(15);
  assert.equal(sent.length, 1);
  assert.equal(state.pendingLocalPlaybackOverride?.targetTime, 15);
  harness.setReserve(async () => null);
  await flush();
  await harness.controller.applyRoomState(
    createRoomState({
      currentTime: 20,
      playState: "paused",
      syncIntent: "explicit-seek",
    }),
  );
  assert.equal(video.currentTime, 20);
  assert.equal(state.pendingLocalPlaybackOverride, null);
});

test("a stale negative playback reply cannot retire a newer coalesced gesture", async (t) => {
  const { harness, state, video, flush, timers } = createScrubHarness();
  t.after(timers.restore);
  let rejectFirst!: () => void;
  harness.setSendPlaybackUpdateOverride((payload) =>
    payload.seq === 1
      ? new Promise((resolve) => {
          rejectFirst = () => resolve({ ok: false });
        })
      : Promise.resolve({ ok: true }),
  );
  state.lastExplicitUserAction = { kind: "seek", at: 20_000 };
  video.currentTime = 5;
  const first = harness.controller.broadcastPlayback(video, "seeking");
  await new Promise<void>((done) => setImmediate(done));
  video.currentTime = 15;
  await harness.controller.broadcastPlayback(video, "seeking");
  const newer = state.pendingLocalPlaybackOverride;
  assert.equal(newer?.targetTime, 15);
  rejectFirst();
  await first;
  assert.equal(state.pendingLocalPlaybackOverride, newer);
  assert.equal(state.lastLocalPlaybackVersion, null);
  await flush();
  assert.equal(harness.runtimeMessages.length, 2);
  assert.equal(state.pendingLocalPlaybackOverride?.targetTime, 15);
});

test("late sequence replies cannot roll back a newer dispatch or cross a room reset", async () => {
  const { harness, video } = createDedupeHarness();
  const replies: Array<(seq: number) => void> = [];
  harness.setReserve(() => new Promise((resolve) => replies.push(resolve)));
  const broadcasts = [1, 2, 3].map(() =>
    harness.controller.broadcastPlayback(video, "pause"),
  );
  await new Promise<void>((done) => setImmediate(done));
  replies[1](52);
  await broadcasts[1];
  replies[0](51);
  await broadcasts[0];
  harness.controller.resetPlaybackSyncState("room cleared");
  replies[2](53);
  await broadcasts[2];
  assert.equal(harness.runtimeMessages.length, 1);
  assert.match(harness.debugLogs.join(" "), /result=dispatch seq=52/);
});

test("playing scrubs leave room for the user's pause even with no echoes", async (t) => {
  const { harness, state, video, sent, seek, flush, timers } =
    createScrubHarness(true);
  t.after(timers.restore);
  for (const position of [40, 35, 30, 25, 20, 15, 10, 5]) await seek(position);
  assert.equal(state.pendingLocalPlaybackOverride?.targetTime, 5);
  video.paused = true;
  state.lastExplicitUserAction = { kind: "pause", at: 20_000 };
  await harness.controller.broadcastPlayback(video, "pause");
  await flush();
  assert.deepEqual(
    sent.map((p) => [p.playState, p.currentTime]),
    [
      ["playing", 40],
      ["paused", 5],
    ],
  );
  assert.equal(sent[1].userInitiated, true);
});

for (const next of [
  "release",
  "pause",
  "stall",
  "remote apply",
  "switch element",
]) {
  test(
    "untagged drag traffic stays bounded without gaining explicit intent: " +
      next,
    async (t) => {
      const { harness, state, video, sent, flush, timers } =
        createScrubHarness(true);
      t.after(timers.restore);
      const c = harness.controller;
      c.setPlayerPointer({ video, moved: true, seek: null });
      for (let time = 10; time < 30; time++) {
        video.currentTime = time;
        video.readyState = 2;
        await c.broadcastPlayback(video, "seeking");
        await c.broadcastPlayback(video, "waiting");
        video.readyState = 4;
        for (const source of [
          "seeked",
          "canplay",
          "playing",
          "timeupdate",
        ] as const)
          await c.broadcastPlayback(video, source);
        await flush();
      }
      c.setPlayerPointer(null);
      if (next === "pause") {
        video.paused = true;
        state.lastExplicitUserAction = { kind: "pause", at: 20_000 };
        await c.broadcastPlayback(video, "pause");
      }
      if (next === "stall") video.readyState = 2;
      if (next === "remote apply") state.programmaticApplyAt = 20_001;
      if (next === "switch element") harness.setVideoElement(createVideo());
      await flush();
      await flush();
      if (next === "remote apply" || next === "switch element") {
        assert.equal(sent.length, 0);
        return;
      }
      assert.equal(sent.length, 1);
      assert.equal(
        sent[0].playState,
        next === "pause"
          ? "paused"
          : next === "stall"
            ? "buffering"
            : "playing",
      );
      assert.equal(sent[0].currentTime, 29);
      assert.equal(sent[0].syncIntent, undefined);
    },
  );
}

test("slow drag steps and heartbeats share one pending seek until release", async (t) => {
  const { harness, video, sent, seek, flush, timers } =
    createScrubHarness(true);
  t.after(timers.restore);
  const { controller } = harness;
  controller.setPlayerPointer({ video, moved: true, seek: null });
  for (const time of [10, 15, 20, 25, 30]) {
    await seek(time);
    await controller.broadcastPlayback(video, "timeupdate");
    await flush();
  }
  assert.deepEqual(
    sent.map((p) => p.currentTime),
    [10],
  );
  controller.setPlayerPointer(null);
  await flush();
  assert.deepEqual(
    sent.map((p) => p.currentTime),
    [10, 30],
  );
});

for (const heartbeat of [false, true]) {
  test(
    "a held backward seek survives gesture expiry" +
      (heartbeat ? " and a heartbeat after release" : ""),
    async (t) => {
      const { harness, video, sent, seek, flush, timers } =
        createScrubHarness(true);
      t.after(timers.restore);
      const { controller } = harness;
      controller.setPlayerPointer({ video, moved: true, seek: null });
      await seek(40);
      await seek(5);
      harness.setNow(23_000);
      video.currentTime = 8;
      controller.setPlayerPointer(null);
      if (heartbeat) await controller.broadcastPlayback(video, "timeupdate");
      await flush();
      assert.equal(sent.length, 2);
      assert.equal(sent[1].currentTime, 8);
      assert.equal(sent[1].syncIntent, "explicit-seek");
      await flush();
      assert.equal(sent[2].syncIntent, "explicit-seek");
      await flush();
      assert.equal(sent.length, 3);
    },
  );
}

test("an early echo only confirms the transmitted target of a held drag", async (t) => {
  const { harness, video, sent, seek, flush, timers } =
    createScrubHarness(true);
  t.after(timers.restore);
  const c = harness.controller;
  c.setPlayerPointer({ video, moved: true, seek: null });
  await seek(10);
  await seek(20);
  await echoOwnState(harness, sent[0]);
  await flush();
  assert.equal(sent.length, 1);
  c.setPlayerPointer(null);
  c.setPlayerPointer({ video, moved: true, seek: null });
  await seek(35);
  await flush();
  assert.equal(sent.length, 1);
  c.setPlayerPointer(null);
  await flush();
  assert.deepEqual(
    sent.map((p) => p.currentTime),
    [10, 35],
  );
  await echoOwnState(harness, sent[1]);
  await flush();
  assert.equal(sent.length, 2);
});

for (const [source, held] of [
  ["waiting", true],
  ["stalled", true],
  ["timeupdate", true],
  ["stalled", false],
] as const) {
  test(
    "a real stall supersedes the playing seek " +
      (held ? "before" : "after") +
      " release via " +
      source,
    async (t) => {
      const { harness, video, sent, seek, flush, timers } =
        createScrubHarness(true);
      t.after(timers.restore);
      const c = harness.controller;
      c.setPlayerPointer({ video, moved: true, seek: null });
      await seek(10);
      await seek(20);
      if (!held) c.setPlayerPointer(null);
      harness.setNow(21_000);
      video.readyState = 2;
      await c.broadcastPlayback(video, source);
      assert.deepEqual(
        sent.map((p) => p.playState),
        ["playing", "buffering"],
      );
      c.setPlayerPointer(null);
      await flush();
      assert.equal(sent.length, 2);
    },
  );
}

test("playing scrubs flush the live position when playback continues", async (t) => {
  const { video, sent, seek, flush, timers } = createScrubHarness(true);
  t.after(timers.restore);
  await seek(10);
  await seek(45);
  video.currentTime = 45.1;
  await flush();
  assert.deepEqual(
    sent.map((p) => p.currentTime),
    [10, 45.1],
  );
  assert.ok(
    sent.every(
      (p) => p.playState === "playing" && p.syncIntent === "explicit-seek",
    ),
  );
});

test("paused scrubs coalesce while the uplink is held and stop on the final room echo", async (t) => {
  const { harness, state, sent, seek, flush, timers } = createScrubHarness();
  t.after(timers.restore);
  for (const position of [10, 15, 20, 25, 30, 35, 40, 45]) await seek(position);
  assert.equal(state.pendingLocalPlaybackOverride?.targetTime, 45);
  await echoOwnState(harness, sent[0]);
  await flush();
  assert.deepEqual(
    sent.map((p) => p.currentTime),
    [10, 45],
  );
  assert.ok(
    sent.every(
      (p) => p.playState === "paused" && p.syncIntent === "explicit-seek",
    ),
  );
  await echoOwnState(harness, sent[1]);
  await flush();
  assert.equal(sent.length, 2);
});

test("an unconfirmed paused scrub retries only the latest target once, including a reversal", async (t) => {
  const { harness, sent, seek, flush, timers } = createScrubHarness();
  t.after(timers.restore);
  await seek(5);
  await echoOwnState(harness, sent[0]);
  await flush();
  await seek(30);
  await seek(5);
  await flush();
  await flush();
  await flush();
  assert.deepEqual(
    sent.map((p) => p.currentTime),
    [5, 30, 5, 5],
  );
  assert.ok(sent[3].seq > sent[2].seq);
});

for (const interruption of ["leave", "switch video", "new action", "destroy"]) {
  test(
    "a paused scrub cannot outlive " + interruption + " during page resolution",
    async (t) => {
      const { harness, state, sharedVideo, sent, seek, timers } =
        createScrubHarness();
      t.after(timers.restore);
      await seek(10);
      await seek(45);
      let resolve!: (video: SharedVideo) => void;
      harness.setCurrentPlaybackVideoOverride(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      timers.scheduled.at(-1)!();
      switch (interruption) {
        case "leave":
          state.activeRoomCode = null;
          harness.controller.resetPlaybackSyncState("room cleared");
          break;
        case "switch video":
          state.activeSharedUrl = "https://www.bilibili.com/video/BV1xx411c7mE";
          break;
        case "new action":
          state.lastExplicitUserAction = { kind: "play", at: 20_010 };
          break;
        case "destroy":
          harness.controller.destroy();
          break;
      }
      resolve(sharedVideo);
      await new Promise<void>((done) => setImmediate(done));
      assert.deepEqual(
        sent.map((p) => p.currentTime),
        [10],
      );
    },
  );
}

test("sync controller collapses repeats once the room has echoed the state", async () => {
  const { harness, video } = createDedupeHarness();

  await harness.controller.broadcastPlayback(video, "seeked");
  assert.equal(harness.runtimeMessages.length, 1);

  await echoOwnState(harness);

  harness.setNow(20_120);
  await harness.controller.broadcastPlayback(video, "canplay");
  harness.setNow(20_240);
  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeMessages.length, 1);
});

test("sync controller keeps re-sending until the room confirms the state", async () => {
  // No echo: the update may have been dropped by the background, the socket, or
  // the server's rate limiter — all of which are silent. The repeats a player
  // event emits are the only retry, so they must go out.
  const { harness, video } = createDedupeHarness();

  await harness.controller.broadcastPlayback(video, "seeked");
  harness.setNow(20_120);
  await harness.controller.broadcastPlayback(video, "canplay");
  harness.setNow(20_240);
  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeMessages.length, 3);
});

test("sync controller still sends once the duplicate window elapses", async () => {
  const { harness, video } = createDedupeHarness();

  await harness.controller.broadcastPlayback(video, "seeked");
  await echoOwnState(harness);
  harness.setNow(21_400); // > duplicateBroadcastWindowMs
  await harness.controller.broadcastPlayback(video, "seeked");

  assert.equal(harness.runtimeMessages.length, 2);
});

test("sync controller never collapses a state change into a duplicate", async () => {
  const { harness, video } = createDedupeHarness();

  await harness.controller.broadcastPlayback(video, "seeked");
  await echoOwnState(harness);
  assert.equal(harness.runtimeMessages.length, 1);

  // playState change — the whole point of the message.
  harness.setNow(20_100);
  video.paused = false;
  await harness.controller.broadcastPlayback(video, "play");
  assert.equal(harness.runtimeMessages.length, 2);
  await echoOwnState(harness, {
    seq: 2,
    playState: "playing",
    serverTime: 20_050,
  });

  // Position actually advanced.
  harness.setNow(20_200);
  video.currentTime = 512.6;
  await harness.controller.broadcastPlayback(video, "timeupdate");
  assert.equal(harness.runtimeMessages.length, 3);
});

test("sync controller does not skip a duplicate that would still fix stale local intent", async () => {
  const { harness, video } = createDedupeHarness();

  await harness.controller.broadcastPlayback(video, "seeked");
  await echoOwnState(harness);
  assert.equal(harness.runtimeMessages.length, 1);

  // Applying a remote state moved the local intent since the last broadcast.
  // Skipping now would strand it, so the payload goes out even though the room
  // already holds an identical one.
  harness.runtimeState.intendedPlayState = "playing";
  harness.setNow(20_100);
  await harness.controller.broadcastPlayback(video, "canplay");

  assert.equal(harness.runtimeMessages.length, 2);
  assert.equal(harness.runtimeState.intendedPlayState, "paused");
});

test("sync controller keeps refreshing the local intent guard while deduping", async () => {
  const { harness, video } = createDedupeHarness();
  harness.setSendPlaybackUpdateOverride(async () => ({ ok: true }));

  await harness.controller.broadcastPlayback(video, "seeked");
  await echoOwnState(harness);
  assert.equal(harness.runtimeState.lastLocalIntentAt, 20_000);

  // The repeat is dropped from the wire, but the guard that stops a stale
  // remote `playing` from overriding this pause must still move forward.
  harness.setNow(20_900);
  await harness.controller.broadcastPlayback(video, "canplay");

  assert.equal(harness.runtimeMessages.length, 1);
  assert.equal(harness.runtimeState.lastLocalIntentAt, 20_900);
  assert.equal(harness.runtimeState.lastLocalIntentPlayState, "paused");
});

test("a lagging buffering snapshot does not strip the soft-apply cooldown", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 514.9,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedUrl = sharedVideo.url;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);

  // A soft-apply convergence just armed the cooldown that keeps the next
  // correction from firing immediately.
  harness.runtimeState.softApplyCooldownUrl = sharedVideo.url;
  harness.runtimeState.softApplyCooldownUntil = 22_500;

  // A peer stalls behind us. Its frozen position is ignored — and because that
  // is a true no-op it must not clear the cooldown either. `shouldSuppressByCooldown`
  // only screens `playing` updates, so stripping it here would let the next
  // ordinary drift re-trigger a correction right away.
  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 10,
      serverTime: 19_900,
      currentTime: 511.94,
      playState: "buffering",
      playbackRate: 1,
    }),
  );

  assert.equal(harness.runtimeState.softApplyCooldownUntil, 22_500);
  assert.equal(harness.runtimeState.softApplyCooldownUrl, sharedVideo.url);
  assert.ok(Math.abs(video.currentTime - 514.9) < 0.001);
});

test("a buffering apply that actually wrote the rate still clears the cooldown", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: false,
    currentTime: 514.9,
    playbackRate: 1,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedUrl = sharedVideo.url;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);
  harness.setNow(20_000);
  harness.runtimeState.softApplyCooldownUrl = sharedVideo.url;
  harness.runtimeState.softApplyCooldownUntil = 22_500;

  // Nothing is catching up, so this buffering heartbeat does carry the room's
  // new rate — it is not a no-op, and leaving the cooldown armed would suppress
  // the next real position correction with nothing left to clear it.
  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 10,
      serverTime: 19_900,
      currentTime: 511.94,
      playState: "buffering",
      playbackRate: 1.5,
    }),
  );

  assert.ok(Math.abs(video.playbackRate - 1.5) < 0.001);
  assert.equal(harness.runtimeState.softApplyCooldownUntil, 0);
  assert.ok(Math.abs(video.currentTime - 514.9) < 0.001);
});

test("sync controller keeps userInitiated on a pause that cancelled a rate catch-up", async () => {
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  const video = createVideo({
    paused: true,
    readyState: 4,
    currentTime: 40,
  });

  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.lastUserGestureAt = 20_350;
  harness.runtimeState.lastForcedPauseAt = 0;
  harness.runtimeState.lastExplicitUserAction = { kind: "pause", at: 20_350 };
  harness.runtimeState.pauseStartedAt = 20_350;
  harness.runtimeState.pauseClassifiedAsBuffer = false;
  // The user's own `pause` handler cancelled the active catch-up, and the rate
  // restore armed this window. Its signature playState is merely whatever the
  // element was doing (paused) — it is NOT an in-flight remote paused-apply, so
  // it must not strip the user-initiated flag and subject peers to the pause
  // debounce.
  harness.runtimeState.programmaticApplyAt = 20_360;
  harness.runtimeState.programmaticApplyUntil = 21_060;
  harness.runtimeState.programmaticApplyScope = "ratechange";
  harness.runtimeState.programmaticApplySignature = {
    url: sharedVideo.url,
    playState: "paused",
    currentTime: 40,
    playbackRate: 1,
  };
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setVideoElement(video);

  harness.controller = createSyncController({
    runtimeState: harness.runtimeState,
    lastAppliedVersionByActor: new Map(),
    broadcastLogState: { key: null, at: 0 },
    ignoredSelfPlaybackLogState: { key: null, at: 0 },
    localIntentGuardMs: 500,
    pauseHoldMs: 1_000,
    initialRoomStatePauseHoldMs: 1_500,
    remoteEchoSuppressionMs: 800,
    remotePlayTransitionGuardMs: 500,
    remoteFollowPlayingWindowMs: 3_000,
    programmaticApplyWindowMs: 700,
    userGestureGraceMs: 300,
    bufferPauseUpgradeMs: 1_500,
    remotePauseDebounceMs: 0,
    duplicateBroadcastWindowMs: 1_000,
    nextSeq: async () => 1,
    markBroadcastAt: () => {},
    getMonotonicNow: () => 20_400,
    debugLog: (message) => harness.debugLogs.push(message),
    shouldLogHeartbeat: () => true,
    sendPlaybackUpdate: async (payload) => {
      harness.runtimeMessages.push({
        type: "content:playback-update",
        payload,
      });
      return null;
    },
    requestRoomStateHydration: async () => null,
    getVideoElement: () => video,
    getCurrentPlaybackVideo: async () => sharedVideo,
    getSharedVideo: () => sharedVideo,
    normalizeUrl: (url) => url?.trim() ?? null,
    notifyRoomStateToasts: () => {},
    maybeShowSharedVideoToast: () => {},
  });

  await harness.controller.broadcastPlayback(video, "pause");

  assert.equal(harness.runtimeMessages.length, 1);
  const payload = (
    harness.runtimeMessages[0] as {
      payload: { playState: string; userInitiated?: boolean };
    }
  ).payload;
  assert.equal(payload.playState, "paused");
  assert.equal(payload.userInitiated, true);
});

test("sync controller does not reuse a pre-apply seek intent for programmatic echoes", async () => {
  const { harness } = createSeekFromBufferingHarness();
  const video = createVideo({ paused: true, readyState: 4, currentTime: 90 });
  harness.setVideoElement(video);
  harness.runtimeState.intendedPlayState = "paused";
  harness.runtimeState.explicitSeekOriginPlayState = "playing";
  // A remote `paused` arrived after the user's seek and is being applied; the
  // currentTime write echoes back as `seeked`.
  harness.runtimeState.programmaticApplyAt = 21_980;
  harness.runtimeState.programmaticApplyUntil = 22_680;

  await harness.controller.broadcastPlayback(video, "seeked");

  // Treating the echo as the earlier user seek would answer the remote pause
  // with `playing` and restart the room.
  assert.notEqual(lastBroadcastPlayState(harness), "playing");
});

/**
 * A client mid-catch-up: the room is at 1x, this client is 0.7s ahead, so the
 * rate-only reconcile lowers `video.playbackRate` to close the gap.
 *
 * The returned harness is positioned at the moment the leak happened in
 * production (#238): the programmatic-apply window has expired, an unrelated
 * explicit user action is inside the gesture grace window (which opens both the
 * soft-apply and the unexpected-rate gate), and the correction session is still
 * running.
 */
async function createActiveCatchUpHarness() {
  const windowStub = installWindowStub();
  const harness = createControllerHarness();
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD?p=1",
    title: "Video",
  };
  establishPlayback(harness.runtimeState);
  harness.runtimeState.localMemberId = "local-member";
  harness.runtimeState.activeSharedUrl = sharedVideo.url;
  harness.setSharedVideo(sharedVideo);
  harness.setCurrentPlaybackVideo(sharedVideo);
  harness.setNow(20_000);
  const video = createVideo({ paused: false, currentTime: 24.7 });
  harness.setVideoElement(video);

  await harness.controller.applyRoomState(
    createRoomState({
      actorId: "remote-member",
      seq: 1,
      serverTime: 19_900,
      currentTime: 24,
      playState: "playing",
      playbackRate: 1,
    }),
  );

  // Precondition, not the assertion under test: the catch-up must actually have
  // elevated the local rate, otherwise the regression below proves nothing.
  assert.ok(
    Math.abs(video.playbackRate - 1) > 0.01,
    `expected an active catch-up rate, got ${video.playbackRate}`,
  );

  // Past programmaticApplyWindowMs (700) so the programmatic gate is shut, and
  // well inside the session's relative-drift restore window.
  harness.setNow(20_800);
  return { harness, video, sharedVideo, windowStub };
}

function lastBroadcastPayload(harness: { runtimeMessages: Array<unknown> }) {
  const message = harness.runtimeMessages.at(-1) as {
    payload: PlaybackState;
  };
  return message.payload;
}

test("sync controller broadcasts the room's base rate, not the temporary catch-up rate", async () => {
  const { harness, video, windowStub } = await createActiveCatchUpHarness();
  try {
    // An unrelated gesture (a seek moments ago) — this is what opened both the
    // soft-apply and the unexpected-rate gate in production.
    harness.runtimeState.lastExplicitUserAction = { kind: "seek", at: 20_800 };

    await harness.controller.broadcastPlayback(video, "playing");

    assert.equal(harness.runtimeMessages.length, 1);
    assert.equal(lastBroadcastPayload(harness).playbackRate, 1);
    // The other half of the bug: writing the temporary rate here taught
    // `shouldSuppressUnexpectedPlaybackRateBroadcast` to accept it, disarming
    // the guard for every later leak.
    assert.equal(harness.runtimeState.intendedPlaybackRate, 1);
  } finally {
    windowStub.restore();
  }
});

test("sync controller broadcasts a user's rate change once their gesture ends the catch-up", async () => {
  const { harness, video, windowStub } = await createActiveCatchUpHarness();
  try {
    // How a real rate change arrives: the user opens the player's speed menu,
    // which is an in-player gesture, so `onRateChange` tears the session down
    // before any broadcast runs. With no session left there is no base rate to
    // report and the user's own rate goes out.
    harness.controller.cancelActiveSoftApply(video, "user-ratechange");
    video.playbackRate = 1.5;
    harness.runtimeState.lastExplicitUserAction = {
      kind: "ratechange",
      at: 20_800,
    };

    await harness.controller.broadcastPlayback(video, "ratechange");

    assert.equal(harness.runtimeMessages.length, 1);
    const payload = lastBroadcastPayload(harness);
    assert.equal(payload.syncIntent, "explicit-ratechange");
    assert.equal(payload.playbackRate, 1.5);
  } finally {
    windowStub.restore();
  }
});

test("sync controller keeps the temporary rate off the wire even when a ratechange looks explicit", async () => {
  const { harness, video, windowStub } = await createActiveCatchUpHarness();
  try {
    // The dangerous half of the same ambiguity: our own catch-up `ratechange`,
    // reclassified as a user action because an unrelated page click landed
    // inside the gesture grace window. There was no in-player gesture, so the
    // session is still alive — and the rate on the element is still ours, not a
    // user's choice. Honouring the tag here is exactly what ratcheted a room
    // from 1x down to 0.53x (#238).
    const temporaryRate = video.playbackRate;
    harness.runtimeState.lastExplicitUserAction = {
      kind: "ratechange",
      at: 20_800,
    };

    await harness.controller.broadcastPlayback(video, "ratechange");

    assert.equal(harness.runtimeMessages.length, 1);
    assert.equal(lastBroadcastPayload(harness).playbackRate, 1);
    assert.notEqual(lastBroadcastPayload(harness).playbackRate, temporaryRate);
    assert.equal(harness.runtimeState.intendedPlaybackRate, 1);
  } finally {
    windowStub.restore();
  }
});
