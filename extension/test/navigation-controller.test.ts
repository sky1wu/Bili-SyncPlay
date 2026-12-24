import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSharedVideoUrl } from "../src/shared/url";
import {
  createContentRuntimeState,
  hasGestureBeenRecorded,
  type ExplicitPlaybackAction,
  type ExplicitUserAction,
} from "../src/content/runtime-state";
import { createNavigationController } from "../src/content/navigation-controller";
import {
  INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
  SHARED_VIDEO_NATURAL_END_WINDOW_MS,
} from "../src/content/timing-constants";

// The gap Bilibili's "即将播放下一个视频" countdown puts between the shared video's
// `ended` event and the SPA navigation to the next one, measured on a production
// log (10:43:27 `onEnded` → 10:43:32 nav decision). The two tests below run
// against the constants the content script actually ships with, so reverting
// `SHARED_VIDEO_NATURAL_END_WINDOW_MS` to the 3s pause hold turns them red.
const BILIBILI_NEXT_VIDEO_COUNTDOWN_MS = 5_000;

function normalizeTestVideoPageUrl(url: string): string | null {
  return url.match(/https:\/\/www\.bilibili\.com\/video\/[^/?]+/)?.[0] ?? null;
}

// Bangumi pages keep the season URL (`/bangumi/play/ss<id>`) in the address bar
// while playing a resolved episode (`/bangumi/play/ep<id>`); the room shares the
// episode URL. Strips the query so `ep249470?from_spmid=...` normalizes to the
// bare episode URL.
function normalizeTestBangumiPageUrl(url: string): string | null {
  return (
    url.match(
      /https:\/\/www\.bilibili\.com\/bangumi\/play\/(?:ep|ss)\d+/,
    )?.[0] ?? null
  );
}

function installWindowStub() {
  const originalWindow = globalThis.window;
  const intervals: Array<() => void> = [];
  let nextTimer = 1;

  const windowStub = {
    setInterval(callback: () => void) {
      intervals.push(callback);
      return nextTimer++;
    },
  };

  Object.assign(globalThis, { window: windowStub });

  return {
    intervals,
    restore() {
      Object.assign(globalThis, { window: originalWindow });
    },
  };
}

test("navigation controller ignores same-video url variants during in-room navigation", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";

  let currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
  let hydrateCalls = 0;
  let pauseCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    debugLog: () => {},
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/video/BV1Em421N7uU/?vd_source=tracking";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 0);
    assert.equal(pauseCalls, 0);
    assert.equal(runtimeState.pendingRoomStateHydration, true);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller hydrates and suppresses autoplay when switching to another shared video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1Em421N7uU";

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let hydrateCalls = 0;
  let pauseCalls = 0;
  let now = 10_000;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {
      // A SPA navigation can bind its replacement element before the controller
      // reaches the pause below. That rebind is newer buffer evidence, so the
      // forced-pause marker must be sampled at the actual pause, not from the
      // navigation's earlier `now` snapshot.
      now = 10_001;
      runtimeState.lastVideoElementBoundAt = now;
    },
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    debugLog: () => {},
    getMonotonicNow: () => now,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 1);
    assert.equal(pauseCalls, 1);
    assert.equal(runtimeState.pendingRoomStateHydration, true);
    assert.equal(runtimeState.intendedPlayState, "paused");
    assert.equal(runtimeState.lastForcedPauseAt, 10_001);
    assert.equal(
      runtimeState.lastForcedPauseAt >= runtimeState.lastVideoElementBoundAt,
      true,
    );
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller suppresses autoplay (load paused) when switching to a non-shared video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-2";
  // The user clicks through to a confirmed non-shared video (recent gesture).
  runtimeState.intendedPlayState = "playing";
  runtimeState.lastUserGestureAt = 9_800;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let hydrateCalls = 0;
  let pauseCalls = 0;
  let pauseHoldCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: (durationMs = 1_500) => {
      pauseHoldCalls += 1;
      runtimeState.pauseHoldUntil = 10_000 + durationMs;
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 1);
    // Arriving at a non-shared video while in a room loads it PAUSED: suppress the
    // page-load autoplay and arm the hold so a later autoplay is also caught. The
    // user's own play gesture re-authorises it (handled in the playback binding).
    assert.equal(pauseCalls, 1);
    assert.equal(pauseHoldCalls, 1);
    assert.equal(runtimeState.intendedPlayState, "paused");
    assert.equal(
      runtimeState.nonSharerAutoplayHoldUrl,
      "https://www.bilibili.com/video/BV1Em421N7uU",
    );
    // Not pre-authorised as explicit local playback — only a manual play does that.
    assert.equal(runtimeState.explicitNonSharedPlaybackUrl, null);
    assert.equal(runtimeState.pendingRoomStateHydration, false);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller suppresses a non-shared SPA navigation immediately via notifyNavigation", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-2";
  runtimeState.intendedPlayState = "playing";
  runtimeState.lastUserGestureAt = 9_800;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let pauseCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // The SPA pushState fires; the page-bridge navigation signal calls
    // notifyNavigation BEFORE the next poll interval would have run. The hold must
    // already be armed so the page-load autoplay is suppressed without the gap.
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    controller.notifyNavigation();

    assert.equal(pauseCalls, 1);
    assert.equal(runtimeState.intendedPlayState, "paused");
    assert.equal(
      runtimeState.nonSharerAutoplayHoldUrl,
      "https://www.bilibili.com/video/BV1Em421N7uU",
    );
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller schedules auto-share when a shared source autoplays to a different video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let hydrateCalls = 0;
  let pauseCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 1);
    assert.equal(pauseCalls, 0);
    assert.equal(
      runtimeState.explicitNonSharedPlaybackUrl,
      "https://www.bilibili.com/video/BV1Em421N7uU",
    );
    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: "https://www.bilibili.com/video/BV1DbiMBwEry",
        nextNormalizedPageUrl: "https://www.bilibili.com/video/BV1Em421N7uU",
        // Not a chained step: no previous in-flight auto-share to re-anchor to.
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller schedules auto-share when a bangumi season page autoplays to the next episode", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  // The room shares the resolved episode URL, not the season URL.
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The shared episode just naturally ended on this page (durable timestamp,
  // within the natural-end window of getMonotonicNow 10_000 /
  // sharedVideoNaturalEndWindowMs 1_500).
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 9_000;

  // The address bar is the SEASON url while playing the shared episode.
  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    // Despite the previous page URL being the season URL (≠ activeSharedUrl), the
    // end-of-shared-video marker identifies this as the shared episode's autoplay
    // and the auto-share is scheduled from the room's confirmed episode.
    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: "https://www.bilibili.com/bangumi/play/ep249469",
        nextNormalizedPageUrl: "https://www.bilibili.com/bangumi/play/ep249470",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller waits for the season natural-end identity before classifying its ep navigation", async () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  const sharedEpisodeUrl = "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = sharedEpisodeUrl;
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  let naturalEndResolutionPending = true;
  let resolveNaturalEnd!: () => void;
  const naturalEndResolution = new Promise<void>((resolve) => {
    resolveNaturalEnd = resolve;
  });
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    getPendingNaturalEndResolution: () =>
      naturalEndResolutionPending ? naturalEndResolution : null,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 6_000,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    controller.notifyNavigation();
    controller.notifyNavigation();
    windowHarness.intervals[0]?.();

    // The navigation signal arrives one window-message task before the bridge
    // reply. It must leave the old page baseline and its generation intact so
    // the event-owned identity remains structurally current.
    assert.equal(runtimeState.playbackContextGeneration, 0);
    assert.deepEqual(autoShareRequests, []);

    runtimeState.sharedVideoNaturalEndUrl = sharedEpisodeUrl;
    runtimeState.sharedVideoNaturalEndAt = 5_000;
    naturalEndResolutionPending = false;
    resolveNaturalEnd();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: sharedEpisodeUrl,
        nextNormalizedPageUrl: "https://www.bilibili.com/bangumi/play/ep249470",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller holds a non-sharer when a bangumi season page autoplays to the next episode", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  // The shared video belongs to another member: the local member is a non-sharer.
  runtimeState.activeSharedByMemberId = "member-2";
  runtimeState.localMemberId = "member-1";
  // The shared episode naturally ended on this page (durable timestamp, within
  // the natural-end window); it is shared by another member, so this is a
  // non-sharer.
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 9_000;

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  let pauseCalls = 0;
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    // The non-sharer's autoplay to the next episode is recognised and paused,
    // and no auto-share is sent (it is not the sharer).
    assert.equal(pauseCalls, 1);
    assert.equal(
      runtimeState.nonSharerAutoplayHoldUrl,
      "https://www.bilibili.com/bangumi/play/ep249470",
    );
    assert.deepEqual(autoShareRequests, []);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller schedules auto-share for a season-page autoplay that follows Bilibili's next-video countdown", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The shared episode ended, then the countdown ran for its full ~5s before the
  // page navigated. This is the #236 case: the season URL in the address bar can
  // never equal the shared episode URL, so the natural-end marker is the ONLY
  // evidence that this navigation is the room's autoplay — and it has to still be
  // valid 5s later.
  const naturalEndAt = 1_000;
  const navigatedAt = naturalEndAt + BILIBILI_NEXT_VIDEO_COUNTDOWN_MS;
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = naturalEndAt;

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    // The shipped constants, so this test fails if the natural-end window is
    // narrowed back to the pause hold.
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => navigatedAt,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: "https://www.bilibili.com/bangumi/play/ep249469",
        nextNormalizedPageUrl: "https://www.bilibili.com/bangumi/play/ep249470",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not auto-share a manual episode click whose navigation resolves after the gesture grace", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The shared episode ended, and the user then MANUALLY clicked a different
  // episode. The click is what caused this navigation, but the SPA took longer to
  // resolve than `userGestureGraceMs`, so `hadRecentUserGesture` is already false
  // by the time the watcher polls. The marker is still inside the widened window
  // (4s < 10s) and `activeSharedUrl` has not changed, so nothing else can tell
  // this apart from an autoplay — the gesture postdating the end is the only
  // evidence, and it must veto for the whole window rather than only 1.2s.
  // Note 4s also exceeds the old 3s window: this negative case is exactly the
  // exposure that widening the window creates.
  const naturalEndAt = 1_000;
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = naturalEndAt;
  runtimeState.lastUserGestureAt = 2_000; // the click, AFTER the end
  const navigatedAt = 5_000; // gesture age 3_000 ≫ userGestureGraceMs 300

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => navigatedAt,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    // The user's own detour is not pushed onto the whole room.
    assert.deepEqual(autoShareRequests, []);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not auto-share a manual episode click that precedes the natural end and resolves after the gesture grace", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The user picked the next episode while the shared one was still on its last
  // seconds, so the click PRECEDES `ended`. "No gesture postdates the end" is
  // therefore satisfied and cannot carry this case — what refuses it is that the
  // veto spans the whole window on BOTH sides of the end. The SPA then resolves
  // well past the gesture grace, so `hadRecentUserGesture` is false and the
  // autoplay branch would otherwise wave the manual destination straight through.
  runtimeState.lastUserGestureAt = 1_000; // the click, BEFORE the end
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 2_000;
  const navigatedAt = 6_000; // marker age 4_000 (was expired under the old 3s window)

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  let pauseCalls = 0;
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => navigatedAt,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    assert.deepEqual(autoShareRequests, []);
    assert.equal(pauseCalls, 0);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller vetoes a pre-end manual click even when the navigation resolves at the very end of the window", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The marker is anchored at `ended`; if the gesture were aged from `now`
  // instead, the two would drift apart and leave a sliver at the tail of the
  // window where the marker is still live but the gesture has just aged out.
  // Here: click at 1s, `ended` at 2s, navigation at 11.5s — marker age 9.5s
  // (< 10s, still valid) but gesture age 10.5s (> 10s, would be forgotten).
  // Anchoring both at `sharedVideoNaturalEndAt` closes it.
  runtimeState.lastUserGestureAt = 1_000;
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 2_000;
  const navigatedAt = 11_500;

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  let pauseCalls = 0;
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => navigatedAt,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    assert.deepEqual(autoShareRequests, []);
    assert.equal(pauseCalls, 0);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller still auto-shares an autoplay whose only gesture long predates the natural end", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The bound on the veto, and the reason it is a window rather than "any gesture
  // ever": the user pressed play at the start of a 24-minute episode and then
  // watched passively. That gesture cannot be what caused this navigation, so the
  // room must still advance. Without the lower bound this would be vetoed and
  // #236 would be only half fixed — every episode after the first manual play
  // would stop auto-sharing.
  runtimeState.lastUserGestureAt = 1_000;
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 1_441_000; // ~24 min later
  const navigatedAt = 1_446_000; // the usual ~5s countdown

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => navigatedAt,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: "https://www.bilibili.com/bangumi/play/ep249469",
        nextNormalizedPageUrl: "https://www.bilibili.com/bangumi/play/ep249470",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not auto-share a seek-to-end autoplay, the accepted cost of having no gesture exception", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The sharer DRAGGED to the last seconds and let it auto-advance. This is a
  // genuine autoplay and the room could in principle follow it — but telling
  // this drag apart from a manual episode click is not something the available
  // signals can do (both are discrete input, and the timestamps interleave both
  // ways), so the rule refuses every gesture in the window and this one loses
  // its auto-share. Recorded as a test rather than left implicit: it is the
  // price of the rule, and a future change that "fixes" it is re-opening the
  // ambiguity that cost #236 five review rounds.
  runtimeState.lastUserGestureAt = 1_000;
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 2_000;
  const navigatedAt = 6_000;

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => navigatedAt,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    assert.deepEqual(
      autoShareRequests,
      [],
      "a gesture in the window refuses the marker, seek or not",
    );
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not force-pause a non-sharer's manual episode click that resolves after the gesture grace", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  // Same slow-resolving manual click, but from a non-sharer: the wrong call here
  // force-pauses a video the user deliberately opened.
  runtimeState.activeSharedByMemberId = "member-2";
  runtimeState.localMemberId = "member-1";
  const naturalEndAt = 1_000;
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = naturalEndAt;
  runtimeState.lastUserGestureAt = 2_000;
  const navigatedAt = 5_000;

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  let pauseCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: () => {},
    debugLog: () => {},
    getMonotonicNow: () => navigatedAt,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    // Not classified as the room's autoplay, so the non-sharer hold does not arm.
    assert.equal(runtimeState.nonSharerAutoplayHoldUrl, null);
    assert.equal(pauseCalls, 0);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not reuse one natural end for a second navigation", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // A manual click that the veto correctly refuses (see the tests above). The
  // catch is what happens NEXT: handling this navigation runs
  // `resetUserGestureState`, which zeroes `lastUserGestureAt` — so on any
  // following navigation the evidence that refuted this one is gone. If the
  // marker outlived its navigation, the manual destination's own follow-up SPA
  // change would then be classified as the room's autoplay and auto-shared.
  runtimeState.lastUserGestureAt = 2_000;
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 1_000;
  let now = 5_000;

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => now,
  });

  try {
    controller.start();

    // Navigation 1: the manual click's destination. Refused.
    currentUrl = "https://www.bilibili.com/bangumi/play/ep249470";
    windowHarness.intervals[0]?.();
    assert.deepEqual(
      autoShareRequests,
      [],
      "the manual destination is not auto-shared",
    );
    assert.equal(
      hasGestureBeenRecorded(runtimeState.lastUserGestureAt),
      false,
      "handling it cleared the gesture that refuted it",
    );

    // Navigation 2: a follow-up identity change on that destination, still
    // inside the natural-end window and with no new gesture to refuse it.
    now = 8_000;
    currentUrl = "https://www.bilibili.com/bangumi/play/ep249471";
    windowHarness.intervals[0]?.();

    assert.deepEqual(
      autoShareRequests,
      [],
      "one natural end explains one navigation, not every navigation after it",
    );
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller ignores a natural-end marker for a video the room no longer shares", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  // Control for the test above: the same countdown-length gap, well inside the
  // widened window, but the room has since moved to a different episode. The
  // marker still names the OLD share, so widening the window must not make this
  // navigation look like a continuation of it.
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249480";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  const naturalEndAt = 1_000;
  const navigatedAt = naturalEndAt + BILIBILI_NEXT_VIDEO_COUNTDOWN_MS;
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = naturalEndAt;

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  let pauseCalls = 0;
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: INITIAL_ROOM_STATE_PAUSE_HOLD_MS,
    sharedVideoNaturalEndWindowMs: SHARED_VIDEO_NATURAL_END_WINDOW_MS,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => navigatedAt,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249490?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    assert.deepEqual(autoShareRequests, []);
    assert.equal(pauseCalls, 0);
    assert.equal(runtimeState.nonSharerAutoplayHoldUrl, null);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not treat an expired end marker as a season-page autoplay", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-2";
  runtimeState.localMemberId = "member-1";
  // A natural-end timestamp that is now EXPIRED (older than the natural-end
  // window: getMonotonicNow 10_000 − 8_000 = 2_000 > 1_500). A later unrelated
  // navigation must not be misread as the shared episode's autoplay-next.
  //
  // The pause hold below is deliberately set WIDER than that elapsed gap, so the
  // gate can only come out expired by reading `sharedVideoNaturalEndWindowMs`.
  // Wiring it back to `initialRoomStatePauseHoldMs` (the #236 conflation) would
  // make the marker look fresh and turn this test red.
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 8_000;

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  let pauseCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 5_000,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249480?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    // The expired marker is ignored: this is treated as an ordinary navigation,
    // so the non-sharer is not force-paused and no autoplay hold is armed.
    assert.equal(pauseCalls, 0);
    assert.equal(runtimeState.nonSharerAutoplayHoldUrl, null);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not auto-share a manual click even when its gesture predates the natural end", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The user clicked another episode in the shared video's last moments; the old
  // video then fired `ended` (recorded WITHOUT a preceding seek) a beat later,
  // so the click gesture predates the natural-end timestamp. The seek-only flag
  // keeps this a manual navigation rather than a misclassified autoplay-next.
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/bangumi/play/ep249469";
  runtimeState.sharedVideoNaturalEndAt = 9_900; // within window; AFTER the gesture
  runtimeState.lastUserGestureAt = 9_800; // recent, and predates the natural end

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss357";
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestBangumiPageUrl,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ep249470?from_spmid=666.25.episode.0";
    windowHarness.intervals[0]?.();

    // The gesture postdates the natural end → it is a manual switch, not an
    // autoplay-next, so it must not be auto-shared.
    assert.deepEqual(autoShareRequests, []);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller chains the next auto-share before the room confirms the previous one", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1aaaaaaaaa";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let currentUrl = "https://www.bilibili.com/video/BV1aaaaaaaaa";
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();

    // A→B autoplay: the room is on A and we own it, so this is a sharer autoplay.
    currentUrl = "https://www.bilibili.com/video/BV1bbbbbbbbb";
    windowHarness.intervals[0]?.();

    assert.equal(
      runtimeState.pendingAutoShareTargetUrl,
      "https://www.bilibili.com/video/BV1bbbbbbbbb",
    );

    // B→C autoplay BEFORE B's room:state returns: `activeSharedUrl` is still A,
    // but the previous page (B) matches the in-flight auto-share target, so this
    // must still be recognised as a sharer autoplay and schedule C. It advances
    // FROM the room's confirmed video (A) — not the page B — so the background can
    // jump the room straight to the latest video the sharer is on (intermediates
    // the tab already left cannot be replayed).
    currentUrl = "https://www.bilibili.com/video/BV1ccccccccc";
    windowHarness.intervals[0]?.();

    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: "https://www.bilibili.com/video/BV1aaaaaaaaa",
        nextNormalizedPageUrl: "https://www.bilibili.com/video/BV1bbbbbbbbb",
        // First step: came straight from the room's confirmed video A.
        previousAutoShareTargetUrl: null,
      },
      {
        previousSharedUrl: "https://www.bilibili.com/video/BV1aaaaaaaaa",
        nextNormalizedPageUrl: "https://www.bilibili.com/video/BV1ccccccccc",
        // Chained step: came from our own in-flight auto-share target B, so the
        // controller may re-anchor to B if it confirms during the settle window.
        previousAutoShareTargetUrl:
          "https://www.bilibili.com/video/BV1bbbbbbbbb",
      },
    ]);
    assert.equal(
      runtimeState.pendingAutoShareTargetUrl,
      "https://www.bilibili.com/video/BV1ccccccccc",
    );
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not auto-share a recent user-initiated navigation", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  runtimeState.lastUserGestureAt = 9_800;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.deepEqual(autoShareRequests, []);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller cancels a pending auto-share on a manual non-autoplay navigation", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // A recent user gesture marks this as a manual detour, not an autoplay.
  runtimeState.lastUserGestureAt = 9_800;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  const autoShareRequests: unknown[] = [];
  let cancelCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    cancelAutoShareNextVideo: () => {
      cancelCalls += 1;
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    // Any genuine navigation cancels a pending auto-share; a manual detour must
    // not re-schedule one.
    assert.equal(cancelCalls, 1);
    assert.deepEqual(autoShareRequests, []);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller suppresses autoplay and does not auto-share a manual navigation to a non-shared video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-2";
  // The room video is paused and the user clicks an in-site link to a local
  // video (a recent gesture).
  runtimeState.intendedPlayState = "paused";
  runtimeState.lastUserGestureAt = 9_900;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let pauseCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    // It is not auto-shared (manual), and the page loads PAUSED: the target is
    // marked as a non-shared autoplay hold (so a delayed autoplay is also held)
    // rather than pre-authorised as explicit playback. A later manual play
    // gesture is what re-authorises it.
    assert.deepEqual(autoShareRequests, []);
    assert.equal(pauseCalls, 1);
    assert.equal(runtimeState.intendedPlayState, "paused");
    assert.equal(
      runtimeState.nonSharerAutoplayHoldUrl,
      "https://www.bilibili.com/video/BV1Em421N7uU",
    );
    assert.equal(runtimeState.explicitNonSharedPlaybackUrl, null);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not auto-share an autoplay that started from a local detour", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // A recent gesture for the first (manual) hop off the shared video.
  runtimeState.lastUserGestureAt = 9_900;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // Manual detour off the shared video A → X (carries a gesture, so it is not
    // auto-shared but it does become the "previous" page).
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();
    assert.deepEqual(autoShareRequests, []);

    // X autoplays on to Y with no gesture. Because the page before this hop was
    // the local detour X (not the shared video A), it must NOT be auto-shared.
    currentUrl = "https://www.bilibili.com/video/BV1NewerVideo";
    windowHarness.intervals[0]?.();

    assert.deepEqual(autoShareRequests, []);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller pauses non-sharer autoplay to a different video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-2";
  runtimeState.intendedPlayState = "playing";

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let hydrateCalls = 0;
  let pauseCalls = 0;
  let pauseHoldCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: (durationMs = 1_500) => {
      pauseHoldCalls += 1;
      runtimeState.pauseHoldUntil = 10_000 + durationMs;
    },
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 1);
    assert.equal(pauseCalls, 1);
    assert.equal(pauseHoldCalls, 1);
    assert.equal(runtimeState.pauseHoldUntil, 11_500);
    assert.equal(runtimeState.intendedPlayState, "paused");
    assert.equal(runtimeState.lastForcedPauseAt > 0, true);
    assert.deepEqual(autoShareRequests, []);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller arms autoplay suppression for a non-shared video that is not playing yet", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-2";
  runtimeState.lastUserGestureAt = 9_800;
  // A stale explicit-playback authorization for the very URL we are arriving at,
  // left over from an earlier visit. The fresh "load paused" arrival must not
  // inherit it, otherwise the binding would treat the page-load autoplay as a
  // pre-authorized manual play and let it run.
  runtimeState.explicitNonSharedPlaybackUrl =
    "https://www.bilibili.com/video/BV1Em421N7uU";

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let hydrateCalls = 0;
  let pauseCalls = 0;
  let pauseHoldCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    // The element has not started playing yet at navigation detection time; its
    // autoplay fires later. The hold (pause-hold + `nonSharerAutoplayHoldUrl`)
    // must be armed so the binding force-pauses that later page-load autoplay.
    getVideoElement: () =>
      ({
        paused: true,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {
      pauseHoldCalls += 1;
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 1);
    // Nothing to pause yet (still paused), but the hold is armed for the later
    // page-load autoplay.
    assert.equal(pauseCalls, 0);
    assert.equal(pauseHoldCalls, 1);
    assert.equal(runtimeState.intendedPlayState, "paused");
    assert.equal(
      runtimeState.nonSharerAutoplayHoldUrl,
      "https://www.bilibili.com/video/BV1Em421N7uU",
    );
    // The stale authorization for this URL is dropped so the load stays paused.
    assert.equal(runtimeState.explicitNonSharedPlaybackUrl, null);
    assert.equal(runtimeState.pendingRoomStateHydration, false);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller suppresses autoplay when navigating through an unstable shared route", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/video/BVfestival?cid=123";

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let hydrateCalls = 0;
  let pauseCalls = 0;

  function normalizeFestival(url: string): string | null {
    if (url.includes("/festival/demo")) {
      return "https://www.bilibili.com/festival/demo";
    }
    return normalizeTestVideoPageUrl(url);
  }

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeFestival,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    debugLog: () => {},
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/festival/demo";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 1);
    assert.equal(pauseCalls, 1);
    assert.equal(runtimeState.pendingRoomStateHydration, true);
    assert.equal(runtimeState.intendedPlayState, "paused");
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller keeps autoplay suppression armed when switching to a non-shared video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-2";
  // A pause hold is still live from the previously shared (paused) video.
  runtimeState.intendedPlayState = "paused";
  runtimeState.pauseHoldUntil = 99_999;
  runtimeState.lastUserGestureAt = 9_800;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let pauseCalls = 0;
  let pauseHoldCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: true,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {
      pauseHoldCalls += 1;
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    // Arriving at a non-shared video keeps autoplay suppressed: the inherited
    // hold is NOT cleared and a fresh hold is armed so the later page-load
    // autoplay is force-paused until the user manually plays.
    assert.equal(runtimeState.pauseHoldUntil, 99_999);
    assert.equal(pauseHoldCalls, 1);
    assert.equal(pauseCalls, 0);
    assert.equal(runtimeState.intendedPlayState, "paused");
    assert.equal(
      runtimeState.nonSharerAutoplayHoldUrl,
      "https://www.bilibili.com/video/BV1Em421N7uU",
    );
    assert.equal(runtimeState.pendingRoomStateHydration, false);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller suppresses autoplay when shared url is an unstable season and page resolved to an episode", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  // Room shares an unstable bangumi season url; the page may belong to it even
  // though it has already resolved to a concrete episode url.
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ss73077";

  let currentUrl = "https://www.bilibili.com/bangumi/play/ss73077";
  let hydrateCalls = 0;
  let pauseCalls = 0;

  function normalizeBangumi(url: string): string | null {
    return (
      url.match(/https:\/\/www\.bilibili\.com\/bangumi\/play\/[^/?]+/)?.[0] ??
      null
    );
  }

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeBangumi,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    debugLog: () => {},
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/bangumi/play/ep1231523";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 1);
    assert.equal(pauseCalls, 1);
    assert.equal(runtimeState.pendingRoomStateHydration, true);
    assert.equal(runtimeState.intendedPlayState, "paused");
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller suppresses autoplay when shared url is not yet known", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  // In a room but the initial room state has not populated the shared url yet
  // (e.g. just joined/switched room before hydration completes). The page may
  // still be the shared video, so an already-playing video must be paused.
  runtimeState.activeSharedUrl = null;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";
  let hydrateCalls = 0;
  let pauseCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: false,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    debugLog: () => {},
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.equal(hydrateCalls, 1);
    assert.equal(pauseCalls, 1);
    assert.equal(runtimeState.pendingRoomStateHydration, true);
    assert.equal(runtimeState.intendedPlayState, "paused");
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller anchors active shared url for post-navigation settle gate", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep1231523";

  let currentUrl = "https://www.bilibili.com/bangumi/play/ep1231523";
  const now = 40_000;

  function normalizeBangumi(url: string): string | null {
    return (
      url.match(/https:\/\/www\.bilibili\.com\/bangumi\/play\/[^/?]+/)?.[0] ??
      null
    );
  }

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeBangumi,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: true,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    debugLog: () => {},
    getMonotonicNow: () => now,
  });

  try {
    controller.start();
    currentUrl =
      "https://www.bilibili.com/bangumi/play/ss73077?from_spmid=666.25.recommend.0";
    windowHarness.intervals[0]?.();

    assert.equal(
      runtimeState.postNavigationAnchorSharedUrl,
      "https://www.bilibili.com/bangumi/play/ep1231523",
    );
    assert.equal(runtimeState.postNavigationAnchorSetAt, now);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller clears any anchor when user navigates back to the shared video url", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep1231523";
  runtimeState.postNavigationAnchorSharedUrl =
    "https://www.bilibili.com/bangumi/play/ep1231523";

  let currentUrl =
    "https://www.bilibili.com/bangumi/play/ss73077?from_spmid=666.25.recommend.0";

  function normalizeBangumi(url: string): string | null {
    return (
      url.match(/https:\/\/www\.bilibili\.com\/bangumi\/play\/[^/?]+/)?.[0] ??
      null
    );
  }

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeBangumi,
    isSupportedVideoPage: (url) => url.includes("/bangumi/play/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: true,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    debugLog: () => {},
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/bangumi/play/ep1231523";
    windowHarness.intervals[0]?.();

    assert.equal(runtimeState.postNavigationAnchorSharedUrl, null);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not anchor when no shared video was active", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = null;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: true,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    debugLog: () => {},
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.equal(runtimeState.postNavigationAnchorSharedUrl, null);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller clears stale gesture state on in-room navigation", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;

  runtimeState.lastUserGestureAt = 9999;
  runtimeState.lastExplicitPlaybackAction = {
    playState: "playing",
    at: 9999,
  } satisfies ExplicitPlaybackAction;
  runtimeState.lastExplicitUserAction = {
    kind: "play",
    at: 9999,
  } satisfies ExplicitUserAction;

  let currentUrl = "https://www.bilibili.com/video/BV1DbiMBwEry";

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => currentUrl,
    normalizeVideoPageUrl: normalizeTestVideoPageUrl,
    isSupportedVideoPage: (url) => url.includes("/video/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () =>
      ({
        paused: true,
      }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    debugLog: () => {},
  });

  try {
    controller.start();
    currentUrl = "https://www.bilibili.com/video/BV1Em421N7uU";
    windowHarness.intervals[0]?.();

    assert.equal(hasGestureBeenRecorded(runtimeState.lastUserGestureAt), false);
    assert.equal(runtimeState.lastExplicitPlaybackAction, null);
    assert.equal(runtimeState.lastExplicitUserAction, null);
  } finally {
    windowHarness.restore();
  }
});

// Festival pages keep a fixed `/festival/<id>` route in the address bar while the
// player swaps videos, so the navigation watcher observes the in-player video
// only through the resolved page-bridge snapshot URL. The route itself
// normalizes to an unstable id; a `?bvid=&cid=` snapshot URL normalizes to the
// resolved `/video/...` page.
/**
 * `paused` 在 lib.dom 里是只读的,但连播用例需要模拟"播放器已被暂停/恢复"这个
 * 状态变化,所以桩类型只把这一项放开为可写。
 */
type MutablePausedVideoStub = Omit<HTMLVideoElement, "paused"> & {
  paused: boolean;
};

const FESTIVAL_ROUTE = "https://www.bilibili.com/festival/MyMuji";

function festivalNavigation(entry: string, shared: string | null) {
  const state = createContentRuntimeState();
  state.activeRoomCode = "ROOM01";
  state.activeSharedUrl = shared;
  state.activeSharedByMemberId = "member-1";
  state.localMemberId = "member-1";
  state.intendedPlayState = "playing";
  state.pendingRoomStateHydration = false;
  const events: string[] = [];
  let address = entry;
  let resolved: string | null = null;
  const controller = createNavigationController({
    runtimeState: state,
    intervalMs: 400,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1500,
    sharedVideoNaturalEndWindowMs: 1500,
    getCurrentPageUrl: () => address,
    getResolvedVideoUrl: () => resolved,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    isSupportedVideoPage: (url) => Boolean(normalizeSharedVideoUrl(url)),
    clearFestivalSnapshot: () => {
      events.push("clear");
      resolved = null;
    },
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      events.push("pause");
    },
    hydrateRoomState: async () => {
      events.push("hydrate");
    },
    activatePauseHold: () => {
      events.push("hold");
    },
    scheduleAutoShareNextVideo: ({ nextNormalizedPageUrl }) =>
      events.push("share " + nextNormalizedPageUrl),
    debugLog: () => {},
    getMonotonicNow: () => 10000,
  });
  return {
    state,
    events,
    observe(snapshot: string | null, url = entry) {
      address = url;
      resolved = snapshot;
      controller.notifyNavigation();
    },
  };
}

test("a festival link containing only the BVID gains its CID without losing the snapshot or pausing", () => {
  const entry = FESTIVAL_ROUTE + "?bvid=BVa";
  const { state, events, observe } = festivalNavigation(
    entry,
    "https://www.bilibili.com/video/BVa?cid=1",
  );
  observe(entry + "&cid=1", entry + "#player");
  observe(null);
  observe(entry + "&cid=1");
  assert.deepEqual(events, []);
  assert.equal(state.pendingRoomStateHydration, false);
  assert.equal(state.intendedPlayState, "playing");

  // After adoption the same BVID with a different CID is a real part change.
  observe(entry + "&cid=2");
  assert.ok(events.includes("clear"));
  assert.ok(events.includes("share https://www.bilibili.com/video/BVa?cid=2"));
});

test("festival discovery never swallows a new visit, a different video or pending room hydration", () => {
  const entry = FESTIVAL_ROUTE + "?bvid=BVa";
  const concrete = entry + "&cid=1";
  const shared = "https://www.bilibili.com/video/BVa?cid=1";
  for (const [initial, room, actual] of [
    [entry, null, entry],
    [entry, "https://www.bilibili.com/video/BVb?cid=1", entry],
    [entry, shared, concrete],
    [entry + "&cid=2", shared, entry + "&cid=2"],
    [entry + "&p=2", shared, entry + "&p=2"],
    [FESTIVAL_ROUTE + "?bvid=BVb", shared, FESTIVAL_ROUTE + "?bvid=BVb"],
    ["https://www.bilibili.com/video/BVa", shared, entry],
  ] as const) {
    const { state, events, observe } = festivalNavigation(initial, room);
    // A real click on another part must retain the load-paused policy.
    state.lastUserGestureAt = 9950;
    observe(concrete, actual);
    assert.ok(events.includes("clear"), initial);
    assert.ok(events.includes("hydrate"), initial);
    assert.ok(events.includes("pause"), initial);
  }
});

test("navigation controller schedules auto-share when a festival page autoplays to the next video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  // The room shares the resolved `/video/...` form of the festival video.
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let resolved: string | null = null;
  let pauseCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // The snapshot first resolves to the *shared* video A — this is discovery of
    // the already-playing video, not an autoplay, so it must not pause or share.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();
    assert.equal(pauseCalls, 0);
    assert.deepEqual(autoShareRequests, []);

    // The festival player autoplays to the next video B; the address bar stays on
    // the festival route, but the resolved snapshot now points at B.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: "https://www.bilibili.com/video/BVa?cid=1",
        nextNormalizedPageUrl: "https://www.bilibili.com/video/BVb?cid=2",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller schedules auto-share when the first festival resolution is already a different video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // The shared video A ended on this festival page (durable natural-end marker
  // within the hold window of getMonotonicNow 10_000 / initialRoomStatePauseHoldMs 1_500).
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.sharedVideoNaturalEndAt = 9_000;

  let resolved: string | null = null;
  let pauseCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // The page-bridge resolves only after the player already auto-advanced to B,
    // so the very first resolution is a confirmably different video. It must NOT
    // be silently adopted — the auto-share has to be scheduled from the room's
    // confirmed video A.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: "https://www.bilibili.com/video/BVa?cid=1",
        nextNormalizedPageUrl: "https://www.bilibili.com/video/BVb?cid=2",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller pauses when the first festival resolution is a different video for a non-sharer", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  // A different member owns the share; this client is a follower.
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-2";
  runtimeState.sharedVideoNaturalEndUrl =
    "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.sharedVideoNaturalEndAt = 9_000;

  let resolved: string | null = null;
  let pauseCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    // A follower's local autoplay to a different video must be paused, not
    // silently adopted.
    assert.equal(pauseCalls, 1);
    assert.equal(runtimeState.intendedPlayState, "paused");
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller suppresses a first festival resolution while a joined room has no shared url yet", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  // Joined a room, but the initial room:state has not arrived yet.
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = null;

  let resolved: string | null = null;
  let pauseCalls = 0;
  let hydrateCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();

    // Not a discovery: in a room with an unknown shared url, the first resolution
    // must engage the initial pause protection until room state confirms, instead
    // of letting the local festival video keep playing.
    assert.equal(pauseCalls, 1);
    assert.equal(hydrateCalls, 1);
    assert.equal(runtimeState.pendingRoomStateHydration, true);
    assert.equal(runtimeState.intendedPlayState, "paused");
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller adopts a first festival resolution without pausing the shared video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  runtimeState.intendedPlayState = "playing";

  let resolved: string | null = null;
  let pauseCalls = 0;
  let hydrateCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();

    // The shared video that just resolved must not be paused, re-hydrated, or
    // flipped into a pending-hydration/paused state.
    assert.equal(pauseCalls, 0);
    assert.equal(hydrateCalls, 0);
    assert.equal(runtimeState.pendingRoomStateHydration, false);
    assert.equal(runtimeState.intendedPlayState, "playing");

    // A redundant re-resolution of the same video is a no-op (identity adopted).
    windowHarness.intervals[0]?.();
    assert.equal(pauseCalls, 0);
    assert.equal(hydrateCalls, 0);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not flip-flop when a festival snapshot is briefly cleared", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let resolved: string | null = null;
  let pauseCalls = 0;
  let hydrateCalls = 0;
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();

    // The snapshot is momentarily cleared (as the nav handler does after a real
    // navigation). The watcher must defer, not treat the bare route as a switch
    // to a non-video page and pause the still-playing shared video.
    resolved = null;
    windowHarness.intervals[0]?.();
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.equal(hydrateCalls, 0);
    assert.deepEqual(autoShareRequests, []);
    assert.equal(runtimeState.pendingRoomStateHydration, false);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller adopts a first festival resolution when the room shares the bare festival route", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  // A manual share whose page bridge failed fell back to the bare festival route,
  // so the room's shared url is unstable rather than a `/video/...` form.
  runtimeState.activeSharedUrl = FESTIVAL_ROUTE;
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  runtimeState.intendedPlayState = "playing";

  let resolved: string | null = null;
  let pauseCalls = 0;
  let hydrateCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {
      hydrateCalls += 1;
    },
    activatePauseHold: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // Resolving the same festival page to a concrete video is discovery, not a
    // switch to a different video — even though it does not equal the unstable
    // shared url. It must not pause/re-hydrate the sharer's own playing video.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.equal(hydrateCalls, 0);
    assert.equal(runtimeState.pendingRoomStateHydration, false);
    assert.equal(runtimeState.intendedPlayState, "playing");
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller defers, not cancels, when a festival address bar keeps a frozen bvid after the snapshot clears", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  // Opened from a share link: the address bar keeps a frozen `?bvid=BVa&cid=1`
  // that normalizes to a *stable* old `/video/BVa` even after the player advances.
  const FROZEN_FESTIVAL_URL =
    "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
  let resolved: string | null = null;
  let pauseCalls = 0;
  let cancelCalls = 0;
  const autoShareRequests: Array<{ nextNormalizedPageUrl: string }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FROZEN_FESTIVAL_URL,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    cancelAutoShareNextVideo: () => {
      cancelCalls += 1;
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // Snapshot resolves to the shared video A (matches the frozen url): no-op.
    resolved = FROZEN_FESTIVAL_URL;
    windowHarness.intervals[0]?.();
    // Same-page autoplay to B is detected and schedules the auto-share.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();
    assert.equal(autoShareRequests.length, 1);
    assert.equal(
      autoShareRequests[0].nextNormalizedPageUrl,
      "https://www.bilibili.com/video/BVb?cid=2",
    );
    const cancelsAfterSchedule = cancelCalls;

    // The nav handler cleared the snapshot; the next poll sees only the frozen
    // `?bvid=BVa` url (normalizes to stable old A). It must DEFER on the festival
    // pathname, not treat it as a navigation B→A that cancels the B auto-share.
    resolved = null;
    windowHarness.intervals[0]?.();
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.equal(cancelCalls, cancelsAfterSchedule);
    assert.equal(autoShareRequests.length, 1);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller auto-shares a same-page autoplay off a bare-route festival share", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  // The room shares this festival page by its bare route (the page bridge failed
  // to resolve a bvid/cid when it was shared), so `activeSharedUrl` is unstable.
  runtimeState.activeSharedUrl = FESTIVAL_ROUTE;
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let resolved: string | null = null;
  let pauseCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // First resolution discovers the bare-route share's concrete video A and
    // records the resolved anchor without pausing/sharing.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();
    assert.deepEqual(autoShareRequests, []);
    assert.equal(
      runtimeState.resolvedSharedVideoUrl,
      "https://www.bilibili.com/video/BVa?cid=1",
    );

    // Same-page autoplay to B: classified via the resolved anchor, auto-shared
    // with the room's bare route as `previousSharedUrl` so the background matches.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: FESTIVAL_ROUTE,
        nextNormalizedPageUrl: "https://www.bilibili.com/video/BVb?cid=2",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller anchors a bare-route festival share even when the address bar keeps a frozen bvid", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  // The room shares this festival page by its bare route, so `activeSharedUrl` is
  // unstable — but this tab opened the page from a share link whose address bar
  // keeps a frozen `?bvid=BVa&cid=1`, so the baseline normalizes to a *stable*
  // `/video/BVa`. The first snapshot resolution to the same A therefore lands on
  // the "normalized unchanged" short-circuit, not the discovery guard.
  runtimeState.activeSharedUrl = FESTIVAL_ROUTE;
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let resolved: string | null = null;
  let pauseCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    // Frozen address bar: keeps the bvid of the video the page was opened on.
    getCurrentPageUrl: () =>
      "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1",
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // First resolution discovers the bare-route share's concrete video A. Its
    // string differs from the frozen address bar (query order) but normalizes to
    // the same stable `/video/BVa`, so it hits the "normalized unchanged" branch —
    // which must still record the resolved anchor.
    resolved = "https://www.bilibili.com/festival/MyMuji?cid=1&bvid=BVa";
    windowHarness.intervals[0]?.();
    assert.deepEqual(autoShareRequests, []);
    assert.equal(
      runtimeState.resolvedSharedVideoUrl,
      "https://www.bilibili.com/video/BVa?cid=1",
    );

    // Same-page autoplay to B is then classified via the recorded anchor and
    // auto-shared with the room's bare route as `previousSharedUrl`.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: FESTIVAL_ROUTE,
        nextNormalizedPageUrl: "https://www.bilibili.com/video/BVb?cid=2",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller anchors a bare-route festival share when the resolved url exactly matches the frozen address bar", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = FESTIVAL_ROUTE;
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  const FROZEN_A = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
  let resolved: string | null = null;
  let pauseCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FROZEN_A,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // The common share-link case: the page bridge resolves A to the exact same
    // URL the frozen address bar holds, hitting the `nextPageUrl ===
    // lastObservedPageUrl` short-circuit before the normalized one. The anchor
    // must still be recorded there.
    resolved = FROZEN_A;
    windowHarness.intervals[0]?.();
    assert.deepEqual(autoShareRequests, []);
    assert.equal(
      runtimeState.resolvedSharedVideoUrl,
      "https://www.bilibili.com/video/BVa?cid=1",
    );

    // Same-page autoplay to B is then classified via the recorded anchor.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.deepEqual(autoShareRequests, [
      {
        previousSharedUrl: FESTIVAL_ROUTE,
        nextNormalizedPageUrl: "https://www.bilibili.com/video/BVb?cid=2",
        previousAutoShareTargetUrl: null,
      },
    ]);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not auto-share a first festival resolution to a different video without a natural-end marker", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  // No natural-end marker, and the previous identity is the bare festival route:
  // a slow-resolving manual detour is indistinguishable from an autoplay past the
  // shared video, so it must NOT be auto-shared (no proof it came from the share).
  runtimeState.sharedVideoNaturalEndUrl = null;

  let resolved: string | null = null;
  let pauseCalls = 0;
  const autoShareRequests: Array<{
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    previousAutoShareTargetUrl: string | null;
  }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    // The page bridge resolves to a different video B with only the bare route as
    // the previous identity and no end marker. Without provable shared-source
    // evidence this is treated as a (possible) manual detour, not auto-shared.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    assert.equal(pauseCalls, 0);
    assert.deepEqual(autoShareRequests, []);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not pause a non-sharer on a first festival resolution to a different video without a natural-end marker", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-2";
  runtimeState.sharedVideoNaturalEndUrl = null;

  let resolved: string | null = null;
  let pauseCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    // Without proof the advance came from the shared video, a follower's first
    // resolution to a different video is left alone (it may be a manual detour);
    // the room corrects them via room state if it was a genuine sharer advance.
    assert.equal(pauseCalls, 0);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller does not auto-share a gesture-driven first festival resolution past the shared video", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";
  runtimeState.sharedVideoNaturalEndUrl = null;
  // A recent manual gesture means this is a user navigation, not an autoplay.
  runtimeState.lastUserGestureAt = 9_900;

  let resolved: string | null = null;
  let pauseCalls = 0;
  const autoShareRequests: unknown[] = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => ({ paused: false }) as HTMLVideoElement,
    playVideo: async () => {},
    pauseVideo: () => {
      pauseCalls += 1;
    },
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    windowHarness.intervals[0]?.();

    // The recent-gesture gate keeps a manual navigation from being misread as the
    // shared video's autoplay, so it is not auto-shared. It is still held paused
    // like any non-shared arrival until the user manually plays.
    assert.deepEqual(autoShareRequests, []);
    assert.equal(pauseCalls, 1);
    assert.equal(runtimeState.intendedPlayState, "paused");
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller resumes the sharer's autoplay-next after the binding's load-pause hold", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let resolved: string | null = null;
  const video: MutablePausedVideoStub = {
    paused: false,
  } as MutablePausedVideoStub;
  let playCalls = 0;
  const autoShareRequests: Array<{ nextNormalizedPageUrl: string }> = [];

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => video,
    playVideo: async () => {
      playCalls += 1;
      video.paused = false;
    },
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: (input) => {
      autoShareRequests.push(input);
    },
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();

    // The player autoplays to B. The playback binding sees the `play` event
    // first — this watcher only polls every 500ms and the festival address bar
    // never changed — so by now B is already force-paused as a "load paused"
    // non-shared arrival.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    video.paused = true;
    runtimeState.intendedPlayState = "paused";
    runtimeState.pauseHoldUntil = 11_500;
    runtimeState.nonSharerAutoplayHoldUrl =
      "https://www.bilibili.com/video/BVb?cid=2";

    windowHarness.intervals[0]?.();

    // Without the resume the sharer auto-shares a paused video and the whole
    // room stops on it.
    assert.equal(playCalls, 1);
    assert.equal(video.paused, false);
    assert.equal(runtimeState.intendedPlayState, "playing");
    assert.equal(runtimeState.pauseHoldUntil, 0);
    assert.deepEqual(
      autoShareRequests.map((request) => request.nextNormalizedPageUrl),
      ["https://www.bilibili.com/video/BVb?cid=2"],
    );
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller leaves a paused autoplay-next alone when no load-pause hold names it", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let resolved: string | null = null;
  const video: MutablePausedVideoStub = {
    paused: false,
  } as MutablePausedVideoStub;
  let playCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => video,
    playVideo: async () => {
      playCalls += 1;
      video.paused = false;
    },
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();

    // B arrives paused, but nothing armed a load-pause hold for it — the pause
    // came from somewhere this controller did not cause (a stall, or the user
    // pressing pause during the countdown). Resuming it would override the
    // player rather than undo our own interference.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    video.paused = true;
    runtimeState.nonSharerAutoplayHoldUrl = null;

    windowHarness.intervals[0]?.();

    assert.equal(playCalls, 0);
    assert.equal(video.paused, true);
  } finally {
    windowHarness.restore();
  }
});

test("navigation controller resumes the sharer's autoplay-next before the binding's queued pause lands", () => {
  const windowHarness = installWindowStub();
  const runtimeState = createContentRuntimeState();
  runtimeState.activeRoomCode = "ROOM01";
  runtimeState.pendingRoomStateHydration = false;
  runtimeState.activeSharedUrl = "https://www.bilibili.com/video/BVa?cid=1";
  runtimeState.activeSharedByMemberId = "member-1";
  runtimeState.localMemberId = "member-1";

  let resolved: string | null = null;
  const video: MutablePausedVideoStub = {
    paused: false,
  } as MutablePausedVideoStub;
  let playCalls = 0;

  const controller = createNavigationController({
    runtimeState,
    intervalMs: 500,
    userGestureGraceMs: 300,
    initialRoomStatePauseHoldMs: 1_500,
    sharedVideoNaturalEndWindowMs: 1_500,
    getCurrentPageUrl: () => FESTIVAL_ROUTE,
    normalizeVideoPageUrl: normalizeSharedVideoUrl,
    getResolvedVideoUrl: () => resolved,
    isSupportedVideoPage: (url) =>
      url.includes("/video/") || url.includes("/festival/"),
    clearFestivalSnapshot: () => {},
    attachPlaybackListeners: () => {},
    getVideoElement: () => video,
    playVideo: async () => {
      playCalls += 1;
      video.paused = false;
    },
    pauseVideo: () => {},
    hydrateRoomState: async () => {},
    activatePauseHold: () => {},
    scheduleAutoShareNextVideo: () => {},
    debugLog: () => {},
    getMonotonicNow: () => 10_000,
  });

  try {
    controller.start();
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVa&cid=1";
    windowHarness.intervals[0]?.();

    // The binding armed the hold on the `play` event but performs the pause in a
    // `setTimeout`, which has NOT run yet — the element still reads as playing.
    // Deciding by `video.paused` here loses the race: the queued pause lands
    // right after and stops the video with nothing left to revert it.
    resolved = "https://www.bilibili.com/festival/MyMuji?bvid=BVb&cid=2";
    video.paused = false;
    runtimeState.intendedPlayState = "paused";
    runtimeState.pauseHoldUntil = 11_500;
    runtimeState.nonSharerAutoplayHoldUrl =
      "https://www.bilibili.com/video/BVb?cid=2";

    windowHarness.intervals[0]?.();

    assert.equal(playCalls, 1);
    assert.equal(runtimeState.intendedPlayState, "playing");
    assert.equal(runtimeState.pauseHoldUntil, 0);
    // What makes the queued pause a no-op when it fires.
    assert.equal(
      runtimeState.explicitNonSharedPlaybackUrl,
      "https://www.bilibili.com/video/BVb?cid=2",
    );
  } finally {
    windowHarness.restore();
  }
});
