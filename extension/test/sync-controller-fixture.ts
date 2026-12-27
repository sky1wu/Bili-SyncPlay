import type {
  PlaybackState,
  RoomState,
  SharedVideo,
} from "@bili-syncplay/protocol";
import { createContentRuntimeState } from "../src/content/runtime-state";
import { createSyncController } from "../src/content/sync-controller";
import { establishPlayback } from "./playback-session-fixture";

export function installWindowStub() {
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

export function createControllerHarness(remotePauseDebounceMs = 0) {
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

export function createRoomState(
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

export function createVideo(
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
  } as StubVideoElement;
}

export function createDedupeHarness(debounceMs = 0) {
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

export function createScrubHarness(playing = false, debounceMs = 0) {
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
