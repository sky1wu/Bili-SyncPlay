import { progressSampleDue } from "./playback-broadcast";
import { awaitingPlayback } from "./playback-session";
import type { SharedVideo } from "@bili-syncplay/protocol";
import {
  bindVideoElement,
  clearExtensionPauseOwnership,
  forcePauseVideo,
  getVideoElement,
  isExtensionOwnedActivePause,
} from "./player-binding";
import {
  evaluateNonSharedPageGuard,
  shouldForcePauseWhileWaitingForInitialRoomState,
} from "./sync-guards";
import type {
  ContentRuntimeState,
  ExplicitUserActionKind,
  LocalPlaybackEventSource,
} from "./runtime-state";
import {
  hasStableSharedVideoIdentity,
  isUnstableSharedVideoUrl,
} from "./video-identity";

export interface PlaybackBindingController {
  start(): void;
  attachPlaybackListeners(): void;
  /**
   * The event-owned identity read for a terminal pause/ended pair, if one is in
   * flight. A navigation signal joins this before it resets the page context so
   * the immutable media event cannot be invalidated by its own autoplay-next.
   */
  getPendingNaturalEndResolution(): Promise<unknown> | null;
  destroy(): void;
}

export function createPlaybackBindingController(args: {
  runtimeState: ContentRuntimeState;
  videoBindIntervalMs: number;
  /**
   * Called when a `<video>` element is bound for the first time or replaced.
   * Lets hydration wait for the element by event rather than polling for it.
   */
  onVideoElementBound?: () => void;
  userGestureGraceMs: number;
  initialRoomStatePauseHoldMs: number;
  /**
   * Window after a `waiting`/`stalled` event during which a subsequent
   * `pause` event is presumed buffer-induced rather than user-initiated.
   */
  bufferSignalWindowMs: number;
  /**
   * Maximum duration to keep reporting a buffer-induced pause as
   * `buffering` to peers before re-broadcasting it as `paused`. Bounds the
   * worst-case desync if a buffer stall turns into a real stop.
   */
  bufferPauseUpgradeMs: number;
  /**
   * Window after the local `<video>` element was (re)bound during which a
   * paused element is presumed to be the player rebuilding itself rather than
   * the user stopping playback. See {@link ContentRuntimeState.lastVideoElementBoundAt}.
   */
  videoRebindBufferSignalMs: number;
  getSharedVideo: () => SharedVideo | null;
  /**
   * Resolves the video actually loaded in the player through the page bridge.
   * Bangumi season routes name the season rather than the episode, so a natural
   * end cannot always be attributed from {@link getSharedVideo} synchronously.
   */
  getCurrentPlaybackVideo: () => Promise<SharedVideo | null>;
  hasRecentRemoteStopIntent: (currentVideoUrl: string) => boolean;
  normalizeUrl: (url: string | undefined | null) => string | null;
  getLastBroadcastAt: () => number;
  broadcastPlayback: (
    video: HTMLVideoElement,
    eventSource?: LocalPlaybackEventSource,
    naturalEnd?: boolean,
  ) => Promise<void>;
  /** Broadcasts an event with the identity already confirmed for that event. */
  broadcastConfirmedPlayback: (
    video: HTMLVideoElement,
    currentVideo: SharedVideo,
    eventSource?: LocalPlaybackEventSource,
    naturalEnd?: boolean,
  ) => Promise<void>;
  cancelActiveSoftApply: (
    video: HTMLVideoElement | null,
    reason: string,
  ) => void;
  maintainActiveSoftApply: (video: HTMLVideoElement) => void;
  applyPendingPlaybackApplication: (video: HTMLVideoElement) => void;
  activatePauseHold: (durationMs?: number) => void;
  debugLog: (message: string) => void;
  /**
   * Monotonic time source. Every timestamp this controller stores and every
   * window it compares is an interval measured on this machine, so none of them
   * may move when the wall clock is stepped. The wall clock is only correct for
   * the wire field `PlaybackState.updatedAt`, which is produced elsewhere.
   */
  getMonotonicNow?: () => number;
}): PlaybackBindingController {
  type NaturalEndContext = {
    video: HTMLVideoElement;
    playbackContextGeneration: number;
    playerSessionGeneration: number;
    activeRoomCode: string;
    activeSharedUrl: string;
    activeSharedByMemberId: string | null;
    localMemberId: string | null;
    endedAt: number;
  };
  type NaturalEndOutcome = "handled" | "unsuppressed" | "stale";

  let videoBindingTimer: number | null = null;
  let pauseBufferUpgradeTimerId: number | null = null;
  let sharerEndedFlushTimerId: number | null = null;
  let destroyed = false;
  let pendingNaturalEndHandling: {
    context: NaturalEndContext;
    promise: Promise<NaturalEndOutcome>;
  } | null = null;
  const monotonicNow = () => args.getMonotonicNow?.() ?? performance.now();
  const scheduleUpgradeTimer = (cb: () => void, ms: number): number | null => {
    if (
      typeof globalThis.window !== "undefined" &&
      typeof globalThis.window.setTimeout === "function"
    ) {
      return globalThis.window.setTimeout(cb, ms) as unknown as number;
    }
    if (typeof globalThis.setTimeout === "function") {
      return globalThis.setTimeout(cb, ms) as unknown as number;
    }
    return null;
  };
  const cancelUpgradeTimer = (id: number): void => {
    if (
      typeof globalThis.window !== "undefined" &&
      typeof globalThis.window.clearTimeout === "function"
    ) {
      globalThis.window.clearTimeout(id);
      return;
    }
    if (typeof globalThis.clearTimeout === "function") {
      globalThis.clearTimeout(id);
    }
  };
  const clearBufferUpgradeTimer = () => {
    if (pauseBufferUpgradeTimerId !== null) {
      cancelUpgradeTimer(pauseBufferUpgradeTimerId);
      pauseBufferUpgradeTimerId = null;
    }
  };
  const clearSharerEndedFlushTimer = () => {
    if (sharerEndedFlushTimerId !== null) {
      cancelUpgradeTimer(sharerEndedFlushTimerId);
      sharerEndedFlushTimerId = null;
    }
  };
  const queuePauseIfCurrent = (
    video: HTMLVideoElement,
    shouldStillPause: () => boolean,
  ): void => {
    const playbackContextGeneration =
      args.runtimeState.playbackContextGeneration;
    window.setTimeout(() => {
      if (
        playbackContextGeneration !==
          args.runtimeState.playbackContextGeneration ||
        getVideoElement() !== video ||
        video.paused ||
        !shouldStillPause()
      ) {
        return;
      }
      forcePauseVideo({
        runtimeState: args.runtimeState,
        video,
        getMonotonicNow: monotonicNow,
      });
    }, 0);
  };
  const clearActivePauseClassification = (video: HTMLVideoElement) => {
    clearExtensionPauseOwnership(video);
    args.runtimeState.pauseStartedAt = 0;
    args.runtimeState.pauseClassifiedAsBuffer = false;
    clearBufferUpgradeTimer();
  };
  const clearActivePauseIfPlaying = (video: HTMLVideoElement): boolean => {
    if (video.paused) {
      return false;
    }
    clearActivePauseClassification(video);
    return true;
  };
  /**
   * Bound the `buffering` classification: if the element is still paused once
   * the window elapses this was not a hiccup, so drop the classification and
   * re-broadcast the real `paused` state to the room.
   */
  const armBufferPauseUpgrade = (video: HTMLVideoElement) => {
    clearBufferUpgradeTimer();
    // The premise is "this element, still in the pause I classified, still in
    // the membership I was armed under" — which is exactly what
    // `playerSessionGeneration` tracks, so it is the only context check needed.
    //
    // Not the ROOM's generation: sharing your own video switches the shared url
    // and bumps that counter, which killed this upgrade on every share and left
    // the room on a stale `buffering` (#258). And not a captured room CODE
    // either: `ROOM01 → null → ROOM01` inside the window restores the captured
    // value while the leave has already ended the session the pause belonged to.
    const playerSessionGeneration = args.runtimeState.playerSessionGeneration;
    const classifiedPauseStartedAt = args.runtimeState.pauseStartedAt;
    pauseBufferUpgradeTimerId = scheduleUpgradeTimer(() => {
      pauseBufferUpgradeTimerId = null;
      if (
        playerSessionGeneration !== args.runtimeState.playerSessionGeneration
      ) {
        return;
      }
      if (
        getVideoElement() !== video ||
        !video.paused ||
        !args.runtimeState.pauseClassifiedAsBuffer ||
        args.runtimeState.pauseStartedAt !== classifiedPauseStartedAt
      ) {
        return;
      }
      args.runtimeState.pauseClassifiedAsBuffer = false;
      args.debugLog(
        `Buffer-pause upgraded to paused after ${args.bufferPauseUpgradeMs}ms, re-broadcasting`,
      );
      void args.broadcastPlayback(video, "pause");
    }, args.bufferPauseUpgradeMs);
  };
  // A bare freshness check is safe here only because "never" is
  // `GESTURE_NEVER_AT`, not `0`: on the monotonic clock a `0` default is
  // *document start*, so this would answer true for the first
  // `userGestureGraceMs` of every page — precisely when a freshly navigated tab
  // is autoplaying and every guard below is what must stop it.
  const hasRecentUserGesture = () =>
    monotonicNow() - args.runtimeState.lastUserGestureAt <
    args.userGestureGraceMs;
  // A genuine intent to control the player (pointer inside the player container
  // or a play-toggle key), as opposed to any document-level gesture. Authorizing
  // playback on a "load paused" non-shared page requires this stronger signal so
  // a stray click on blank space / a popup cannot wave the page-load autoplay
  // through.
  const hasRecentUserGestureInPlayer = () =>
    monotonicNow() - args.runtimeState.lastUserGestureInPlayerAt <
    args.userGestureGraceMs;
  // The user just PERSISTENTLY selected a playback speed (Shift+1 / Shift+2).
  // Hold-to-fast-forward is deliberately not one — see `isRateControlGesture`.
  //
  // This used to carry a `lastRateControlGestureAt > 0` presence check, on the
  // reasoning that the sibling `hasRecentUserGestureInPlayer` "already covered"
  // the page's opening `userGestureGraceMs`. That was backwards: the sibling had
  // the same `0` default and so was *itself* true across that span rather than
  // covering it. The sentinel is now `GESTURE_NEVER_AT`, which makes every one of
  // these freshness checks answer correctly on its own, so the presence check is
  // gone rather than duplicated into a second source of truth.
  const hasRecentRateControlGesture = () =>
    monotonicNow() - args.runtimeState.lastRateControlGestureAt <
    args.userGestureGraceMs;
  // A FRESH in-player play intent: an in-player gesture that also postdates the
  // last forced pause. While the page bridge resolves, the unconfirmed-context
  // hold force-pauses (updating `lastForcedPauseAt`); the SAME click that
  // triggered that pause must not then authorize the delayed `play`/`playing`
  // once the bridge resolves — only a gesture made AFTER the forced pause counts
  // as a new play intent (mirrors `shouldPreRecordNonSharedExplicitPlay`).
  const hasFreshInPlayerPlayIntent = () =>
    hasRecentUserGestureInPlayer() &&
    args.runtimeState.lastUserGestureInPlayerAt >
      args.runtimeState.lastForcedPauseAt;
  const getRecentExplicitSeekWithoutNewGestureAt = (): number | null => {
    const explicitAction = args.runtimeState.lastExplicitUserAction;
    if (
      explicitAction?.kind !== "seek" ||
      monotonicNow() - explicitAction.at >= args.userGestureGraceMs
    ) {
      return null;
    }

    return args.runtimeState.lastUserGestureAt <= explicitAction.at
      ? explicitAction.at
      : null;
  };

  // A single drag can emit hundreds of identical delayed callbacks even
  // when there is no explicit action. Keep only the latest per event type.
  const followUps = new Map<LocalPlaybackEventSource, { timer: number }>();

  function scheduleBroadcast(
    video: HTMLVideoElement,
    eventSource: LocalPlaybackEventSource,
    followUpMs?: number,
  ) {
    // Every DOM-event-driven broadcast funnels through here, so this is the one
    // place guaranteed to see an unobserved pause before it is reported. Which
    // event happens to notice first is not predictable — a stalled element has
    // been observed surfacing through `ratechange` (the player resetting the
    // rate) with no transport event ahead of it — so classifying per handler
    // leaves a hole for every source that was not listed.
    classifyUnobservedPauseAsBuffer(video);
    void args.broadcastPlayback(video, eventSource);
    if (followUpMs) {
      // A drag schedules many seeked/canplay callbacks. Once a newer action
      // owns the element, only its own follow-up should report the live state.
      const {
        playerSessionGeneration,
        playbackContextGeneration,
        lastExplicitUserAction,
      } = args.runtimeState;
      const previous = followUps.get(eventSource);
      if (previous) window.clearTimeout(previous.timer);
      const pending = { timer: 0 };
      followUps.set(eventSource, pending);
      pending.timer = window.setTimeout(() => {
        if (followUps.get(eventSource) !== pending) return;
        followUps.delete(eventSource);
        if (
          lastExplicitUserAction !== args.runtimeState.lastExplicitUserAction ||
          playbackContextGeneration !==
            args.runtimeState.playbackContextGeneration ||
          playerSessionGeneration !==
            args.runtimeState.playerSessionGeneration ||
          getVideoElement() !== video
        ) {
          return;
        }
        void args.broadcastPlayback(video, eventSource);
      }, followUpMs);
    }
  }

  /**
   * Whether the event being handled is our own programmatic apply echoing back
   * rather than something the user did.
   *
   * Applying a remote state writes `currentTime`/`playbackRate` and calls
   * `play()`/`pause()`, all of which dispatch exactly the DOM events a user
   * would produce. The `rememberExplicit*` helpers below only ask whether *any*
   * page gesture happened in the last `userGestureGraceMs`, so an unrelated
   * click moments earlier is enough for those echoes to be recorded as
   * deliberate user actions. They then feed the seek-intent tagging, the
   * broadcast play-state forcing, and even `shouldSuppressProgrammaticEvent`'s
   * own bypass — letting an apply wave itself back out to the room.
   *
   * Taking over the player mid-apply is still genuinely the user, so a gesture
   * made AFTER the window opened lifts the guard — but it has to be an
   * IN-PLAYER one. The tracker is document/window level, so a click on blank
   * space or the danmaku box refreshes `lastUserGestureAt` without expressing
   * any intent to control playback; accepting that would leave the exact hole
   * this guard exists to close, since the echoes would then be recorded and go
   * on to satisfy `shouldSuppressProgrammaticEvent`'s explicit-action bypass.
   *
   * Known limitation: `isGestureInsidePlayer` only counts play-toggle keys, so
   * an arrow-key seek inside the (700ms) window is not recognised as taking
   * over and its `explicit-seek` tag is dropped. The seek itself still reaches
   * the room through the ordinary position path — it is just not flagged as
   * deliberate. Widening the key set is deliberately avoided here because the
   * same predicate authorizes playback on "load paused" pages, where arrow keys
   * must NOT count.
   *
   * Both timestamps come from `performance.now()`, whose resolution browsers
   * coarsen, so a gesture landing in the same tick as the window opening is
   * genuinely ambiguous. Ties go to the user (`<`, not `<=`): mistaking an echo for a user
   * action is merely the behaviour that existed before this guard, whereas
   * discarding a real interaction would be a new harm introduced by it.
   */
  function isProgrammaticEventEcho(kind: ExplicitUserActionKind): boolean {
    // A ratechange-scoped window only wrote a playback rate, so it can only
    // explain a `ratechange`. It is typically armed BY the action being
    // recorded here (`onSeeking` / `onPause` cancel the soft apply before
    // recording), which would otherwise make every such gesture look like our
    // own echo a few milliseconds after the user made it.
    if (
      args.runtimeState.programmaticApplyScope === "ratechange" &&
      kind !== "ratechange"
    ) {
      return false;
    }
    return (
      monotonicNow() < args.runtimeState.programmaticApplyUntil &&
      args.runtimeState.lastUserGestureInPlayerAt <
        args.runtimeState.programmaticApplyAt
    );
  }

  function rememberExplicitPlaybackAction(playState: "playing" | "paused") {
    if (isProgrammaticEventEcho(playState === "playing" ? "play" : "pause")) {
      return;
    }
    if (
      monotonicNow() - args.runtimeState.lastUserGestureAt <
        args.userGestureGraceMs &&
      args.runtimeState.lastUserGestureAt > args.runtimeState.lastForcedPauseAt
    ) {
      args.runtimeState.lastExplicitPlaybackAction = {
        playState,
        at: monotonicNow(),
      };
    }
  }

  function rememberExplicitUserAction(
    kind: ExplicitUserActionKind,
    pointerSeek = false,
  ) {
    if (isProgrammaticEventEcho(kind)) {
      return;
    }
    // An established drag can outlast the pointerdown gesture window.
    const continuingDrag =
      kind === "seek" &&
      args.runtimeState.playerPointer?.video === getVideoElement() &&
      args.runtimeState.lastExplicitUserAction?.kind === "seek" &&
      args.runtimeState.lastExplicitUserAction.at >=
        args.runtimeState.lastUserGestureAt &&
      args.runtimeState.lastExplicitUserAction.at >=
        args.runtimeState.programmaticApplyAt;
    if (
      (pointerSeek ||
        continuingDrag ||
        monotonicNow() - args.runtimeState.lastUserGestureAt <
          args.userGestureGraceMs) &&
      args.runtimeState.lastUserGestureAt > args.runtimeState.lastForcedPauseAt
    ) {
      if (
        kind === "play" &&
        args.runtimeState.lastExplicitUserAction?.kind === "seek" &&
        monotonicNow() - args.runtimeState.lastExplicitUserAction.at <
          args.userGestureGraceMs &&
        args.runtimeState.lastUserGestureAt <=
          args.runtimeState.lastExplicitUserAction.at
      ) {
        return;
      }
      const previousAction = args.runtimeState.lastExplicitUserAction;
      args.runtimeState.lastExplicitUserAction = {
        kind,
        at: monotonicNow(),
      };
      if (kind === "seek") {
        // One gesture produces `seeking` and `seeked`, and the `seeking`
        // broadcast can write `intendedPlayState` back to `playing`.
        // Re-snapshotting on `seeked` would therefore record the write-back
        // rather than the origin, erasing a `buffering` start. Only the first
        // event of a seek establishes the origin; the rest inherit it.
        // A forced pause invalidates the seek that preceded it, so the next
        // gesture starts a NEW seek even inside the grace window — inheriting
        // the old origin there would let a `buffering` start survive into a
        // scrub of the now-paused video and force it to `playing`.
        const continuesInFlightSeek =
          previousAction?.kind === "seek" &&
          previousAction.at > args.runtimeState.lastForcedPauseAt &&
          (continuingDrag ||
            monotonicNow() - previousAction.at < args.userGestureGraceMs);
        if (!continuesInFlightSeek) {
          args.runtimeState.explicitSeekOriginPlayState =
            args.runtimeState.intendedPlayState;
        }
      } else {
        args.runtimeState.explicitSeekOriginPlayState = null;
      }
    }
  }

  /**
   * Whether a paused-apply we performed ourselves is still in flight. When we
   * apply a remote `paused` we hard-seek and then call `video.pause()`, which
   * trips the very events the buffer classifiers watch; treating those as a
   * local stall would leak the applied state back out as `buffering`.
   */
  function isInsideProgrammaticPausedWindow(now: number): boolean {
    const signature = args.runtimeState.programmaticApplySignature;
    if (
      signature === null ||
      // A ratechange-scoped window never applied a remote pause; its playState
      // is only whatever the element happened to be doing when the rate was
      // restored, so reading it as an in-flight paused-apply would suppress the
      // buffer classification for a stall we really are experiencing.
      args.runtimeState.programmaticApplyScope !== "all" ||
      signature.playState !== "paused" ||
      now >= args.runtimeState.programmaticApplyUntil
    ) {
      return false;
    }

    const normalizedSharedUrl = args.normalizeUrl(args.getSharedVideo()?.url);
    return (
      normalizedSharedUrl !== null && normalizedSharedUrl === signature.url
    );
  }

  /**
   * Classify a paused element that never emitted a `pause` event.
   *
   * Bilibili's player rebuilds its media element to recover from a buffer
   * stall, and the replacement element *starts* paused — there is no state
   * transition, so no `pause` event is dispatched and `onPause`'s classifier
   * never runs. Whatever the element emits next reports `paused` to the room:
   * every peer stops, hard-seeks, and resumes about a second later.
   *
   * Detect it from the state instead — the element is paused, we never recorded
   * a pause for it, the room still believes we are playing, and no user gesture
   * accounts for it. Classifying it as buffer-induced routes the broadcast
   * through the existing `buffering` state (which leaves peers playing) and arms
   * the same bounded upgrade, so a stall that never recovers is still reported
   * as a genuine `paused` afterwards.
   *
   * Called from `scheduleBroadcast` rather than from individual handlers: the
   * event that first observes the stall varies (`seeking`/`canplay` were the
   * originally handled cases, but `ratechange` has been observed arriving first
   * when the player resets the playback rate), and every miss costs peers a
   * spurious pause. All five preconditions below are event-agnostic, so running
   * it on the shared path is both safe and complete.
   */
  function classifyUnobservedPauseAsBuffer(video: HTMLVideoElement): void {
    const now = monotonicNow();
    if (clearActivePauseIfPlaying(video)) {
      return;
    }
    if (
      args.runtimeState.pauseStartedAt > 0 ||
      args.runtimeState.intendedPlayState !== "playing" ||
      hasRecentUserGesture() ||
      isInsideProgrammaticPausedWindow(now)
    ) {
      return;
    }

    args.runtimeState.pauseStartedAt = now;
    args.runtimeState.pauseClassifiedAsBuffer = true;
    const boundAt = args.runtimeState.lastVideoElementBoundAt;
    args.debugLog(
      `Classified unobserved pause as buffering (no pause event, boundAgo=${
        boundAt > 0 ? now - boundAt : "n/a"
      })`,
    );
    armBufferPauseUpgrade(video);
  }

  function shouldTreatRateChangeAsProgrammatic(
    video: HTMLVideoElement,
  ): boolean {
    const signature = args.runtimeState.programmaticApplySignature;
    if (
      !signature ||
      monotonicNow() >= args.runtimeState.programmaticApplyUntil
    ) {
      return false;
    }

    const currentVideo = args.getSharedVideo();
    const normalizedCurrentUrl = args.normalizeUrl(currentVideo?.url);
    if (!normalizedCurrentUrl || normalizedCurrentUrl !== signature.url) {
      return false;
    }

    return Math.abs(video.playbackRate - signature.playbackRate) <= 0.01;
  }

  function isCurrentVideoShared(currentVideo: SharedVideo | null): boolean {
    if (!currentVideo || !args.runtimeState.activeSharedUrl) {
      return false;
    }
    return (
      args.normalizeUrl(currentVideo.url) === args.runtimeState.activeSharedUrl
    );
  }

  /**
   * Whether the synchronous identity is authoritative for a natural-end
   * decision. A festival URL remains address-bar-opaque even when its frozen
   * query parses into a stable-looking `bvid:cid`, so both the parsed identity
   * and the route itself must be stable.
   */
  function hasSynchronousNaturalEndIdentity(
    currentVideo: SharedVideo | null,
  ): boolean {
    let pageUrl = currentVideo?.url ?? null;
    if (typeof globalThis.window !== "undefined") {
      try {
        pageUrl = globalThis.window.location?.href ?? pageUrl;
      } catch {
        // An isolated test or a page teardown can make Location unavailable;
        // the resolved identity remains the conservative fallback below.
      }
    }
    return Boolean(
      hasStableSharedVideoIdentity(currentVideo) &&
      !isUnstableSharedVideoUrl(pageUrl) &&
      !isUnstableSharedVideoUrl(currentVideo?.url ?? null),
    );
  }

  /**
   * Record that the room's shared video reached its natural end on this page.
   * This durable timestamp (cleared only by a shared-url change / room teardown)
   * lets the navigation controller recognise the autoplay-next that follows,
   * independent of the broadcast-suppression markers it clears eagerly. Set for
   * both roles — the sharer uses it to auto-share, a non-sharer to hold.
   */
  function markSharedVideoNaturalEnd(
    currentVideo: SharedVideo | null,
    endedAt: number,
  ): void {
    if (
      !args.runtimeState.activeRoomCode ||
      !args.runtimeState.activeSharedUrl ||
      !isCurrentVideoShared(currentVideo)
    ) {
      return;
    }
    args.runtimeState.sharedVideoNaturalEndUrl =
      args.runtimeState.activeSharedUrl;
    // Anchor the marker on the media event, not on a later page-bridge reply.
    // The navigation controller measures its gesture and expiry windows from
    // this instant, so moving it across an await would silently widen both.
    args.runtimeState.sharedVideoNaturalEndAt = endedAt;
  }

  function isLocalSharedSource(): boolean {
    return Boolean(
      args.runtimeState.localMemberId &&
      args.runtimeState.activeSharedByMemberId &&
      args.runtimeState.localMemberId ===
        args.runtimeState.activeSharedByMemberId,
    );
  }

  function shouldHoldNonSharerAtSharedVideoEnd(
    currentVideo: SharedVideo | null,
  ): boolean {
    if (
      !args.runtimeState.activeRoomCode ||
      !args.runtimeState.activeSharedUrl ||
      !args.runtimeState.localMemberId ||
      !args.runtimeState.activeSharedByMemberId ||
      isLocalSharedSource()
    ) {
      return false;
    }

    return isCurrentVideoShared(currentVideo);
  }

  /**
   * Hold a non-sharer paused once the shared video reaches its natural end.
   *
   * We intentionally wait for the real `ended` event instead of pausing a fixed
   * margin before the end: pre-pausing stopped the non-sharer prematurely (and
   * cut off the final frames/audio) whenever no auto-advance actually followed —
   * e.g. Bilibili autoplay disabled or no next episode. By acting on `ended` the
   * viewer always sees the whole video, while the armed pause hold plus the
   * resume guard re-pause any local autoplay that continues in the same element
   * (multi-part videos); cross-video autoplay is handled by the navigation
   * controller.
   */
  function holdNonSharerAtSharedVideoEnd(
    video: HTMLVideoElement,
    currentVideo: SharedVideo | null,
  ): boolean {
    if (!shouldHoldNonSharerAtSharedVideoEnd(currentVideo)) {
      return false;
    }

    args.runtimeState.intendedPlayState = "paused";
    args.runtimeState.suppressedLocalEndPauseUrl =
      args.runtimeState.activeSharedUrl;
    args.runtimeState.suppressedLocalEndPauseUntil =
      monotonicNow() + args.initialRoomStatePauseHoldMs;
    args.activatePauseHold(args.initialRoomStatePauseHoldMs);
    args.debugLog(
      `Held non-sharer at shared video natural end to block local autoplay-next`,
    );
    forcePauseVideo({
      runtimeState: args.runtimeState,
      video,
      getMonotonicNow: monotonicNow,
    });
    return true;
  }

  /**
   * Arm broadcast suppression when the local *sharer's* own shared video reaches
   * its natural end. Unlike the non-sharer hold this does not pause the player —
   * the sharer must keep playing to autoplay into the next episode — it only
   * stops the end `pause` (and the next-episode seek-to-0 emitted while the page
   * URL still resolves the old video) from being broadcast as updates against
   * the still-shared old video. Without it every peer would briefly see
   * "{sharer} paused the video" and "{sharer} jumped to 0:00" right before the
   * auto-share of the next video lands. The suppression is released by
   * {@link createSyncController}'s broadcast gate once the next share confirms, a
   * fresh user gesture replays it, the page moves on, or the timeout elapses.
   *
   * When no autoplay-next actually follows (the last episode, or Bilibili
   * autoplay disabled) there is no later navigation/share/seek to drive the
   * gate's lazy clear, so a deferred flush re-broadcasts the terminal paused
   * state once the suppression window elapses; otherwise the room — and any
   * new joiners — would keep seeing the shared video as still playing.
   */
  function armSharerSharedVideoEndSuppression(
    video: HTMLVideoElement,
    currentVideo: SharedVideo | null,
    endedAt: number,
  ): boolean {
    if (
      !args.runtimeState.activeRoomCode ||
      !args.runtimeState.activeSharedUrl ||
      !args.runtimeState.localMemberId ||
      !args.runtimeState.activeSharedByMemberId ||
      !currentVideo ||
      !isLocalSharedSource() ||
      !isCurrentVideoShared(currentVideo)
    ) {
      // DIAGNOSTIC: report which condition blocked arming so a missed
      // autoplay-next (e.g. a seek to the very end advancing without it) can be
      // traced. `currentVideoShared` is the common suspect when the page bridge
      // resolves the next part before the end fires.
      args.debugLog(
        `Sharer end-of-video suppression not armed (room=${Boolean(
          args.runtimeState.activeRoomCode,
        )} sharedUrl=${Boolean(
          args.runtimeState.activeSharedUrl,
        )} localMember=${Boolean(
          args.runtimeState.localMemberId,
        )} sharedBy=${Boolean(
          args.runtimeState.activeSharedByMemberId,
        )} localSharer=${isLocalSharedSource()} currentVideoShared=${isCurrentVideoShared(
          currentVideo,
        )} resolved=${args.normalizeUrl(currentVideo?.url)} active=${args.runtimeState.activeSharedUrl})`,
      );
      return false;
    }

    const armedUrl = args.runtimeState.activeSharedUrl;
    // Keep replay evidence on the same timeline as the media event. A fresh
    // page-bridge read may return after a user gesture; arming at reply time
    // would make that post-end gesture look older than the suppression itself.
    const armedAt = endedAt;
    const suppressionUntil = armedAt + args.initialRoomStatePauseHoldMs;
    args.runtimeState.sharerEndedSuppressionUrl = armedUrl;
    args.runtimeState.sharerEndedSuppressionUntil = suppressionUntil;
    args.runtimeState.sharerEndedSuppressionArmedAt = armedAt;
    clearSharerEndedFlushTimer();
    sharerEndedFlushTimerId = scheduleUpgradeTimer(
      () => {
        sharerEndedFlushTimerId = null;
        settleSharerEndedSuppression(armedUrl, armedAt, video, currentVideo);
      },
      Math.max(0, suppressionUntil - monotonicNow()),
    );
    args.debugLog(
      `Suppressed sharer end-of-video broadcasts to keep autoplay-next handoff quiet`,
    );
    return true;
  }

  function captureNaturalEndContext(
    video: HTMLVideoElement,
    endedAt: number,
  ): NaturalEndContext | null {
    if (
      !args.runtimeState.activeRoomCode ||
      !args.runtimeState.activeSharedUrl
    ) {
      return null;
    }
    return {
      video,
      playbackContextGeneration: args.runtimeState.playbackContextGeneration,
      playerSessionGeneration: args.runtimeState.playerSessionGeneration,
      activeRoomCode: args.runtimeState.activeRoomCode,
      activeSharedUrl: args.runtimeState.activeSharedUrl,
      activeSharedByMemberId: args.runtimeState.activeSharedByMemberId ?? null,
      localMemberId: args.runtimeState.localMemberId ?? null,
      endedAt,
    };
  }

  /**
   * An async page-world result may only classify the exact media event that
   * requested it. A navigation, room/share/ownership change or replacement
   * video makes that decision stale. Gesture evidence is deliberately excluded
   * from this lifetime: it classifies a later replay/navigation but does not
   * replace the room, video element or natural-end event. `video.ended` is
   * likewise not re-read here: autoplay-next may already have resumed the same
   * element by the time the bridge replies, and that continuation is the event
   * this marker exists to classify.
   */
  function isNaturalEndContextStructurallyCurrent(
    context: NaturalEndContext,
  ): boolean {
    return (
      !destroyed &&
      context.playbackContextGeneration ===
        args.runtimeState.playbackContextGeneration &&
      context.playerSessionGeneration ===
        args.runtimeState.playerSessionGeneration &&
      getVideoElement() === context.video &&
      args.runtimeState.activeRoomCode === context.activeRoomCode &&
      args.runtimeState.activeSharedUrl === context.activeSharedUrl &&
      (args.runtimeState.activeSharedByMemberId ?? null) ===
        context.activeSharedByMemberId &&
      (args.runtimeState.localMemberId ?? null) === context.localMemberId
    );
  }

  function sameNaturalEndContext(
    left: NaturalEndContext,
    right: NaturalEndContext,
  ): boolean {
    return (
      left.video === right.video &&
      left.playbackContextGeneration === right.playbackContextGeneration &&
      left.playerSessionGeneration === right.playerSessionGeneration &&
      left.activeRoomCode === right.activeRoomCode &&
      left.activeSharedUrl === right.activeSharedUrl &&
      left.activeSharedByMemberId === right.activeSharedByMemberId &&
      left.localMemberId === right.localMemberId
    );
  }

  function applySharedVideoNaturalEnd(
    video: HTMLVideoElement,
    currentVideo: SharedVideo | null,
    endedAt: number,
  ): NaturalEndOutcome {
    markSharedVideoNaturalEnd(currentVideo, endedAt);
    if (holdNonSharerAtSharedVideoEnd(video, currentVideo)) {
      return "handled";
    }
    return armSharerSharedVideoEndSuppression(video, currentVideo, endedAt)
      ? "handled"
      : "unsuppressed";
  }

  function resolveSharedVideoNaturalEnd(
    context: NaturalEndContext,
  ): Promise<NaturalEndOutcome> {
    if (
      pendingNaturalEndHandling &&
      sameNaturalEndContext(pendingNaturalEndHandling.context, context)
    ) {
      return pendingNaturalEndHandling.promise;
    }

    let currentVideoRead: Promise<SharedVideo | null>;
    try {
      // Start the page-world read inside the media event's task. Bilibili can
      // push the next episode's URL before that task returns; deferring this
      // call to a microtask would capture the destination visit instead.
      currentVideoRead = Promise.resolve(args.getCurrentPlaybackVideo());
    } catch (error) {
      currentVideoRead = Promise.reject(error);
    }

    const promise = currentVideoRead
      .then((currentVideo): NaturalEndOutcome => {
        if (!isNaturalEndContextStructurallyCurrent(context)) {
          args.debugLog(
            "Dropped stale natural-end identity after resolving the current video",
          );
          return "stale";
        }
        return applySharedVideoNaturalEnd(
          context.video,
          currentVideo,
          context.endedAt,
        );
      })
      .catch((error: unknown): NaturalEndOutcome => {
        if (!isNaturalEndContextStructurallyCurrent(context)) {
          return "stale";
        }
        args.debugLog(
          `Could not resolve current video at natural end: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return applySharedVideoNaturalEnd(context.video, null, context.endedAt);
      })
      .finally(() => {
        if (pendingNaturalEndHandling?.context === context) {
          pendingNaturalEndHandling = null;
        }
      });
    pendingNaturalEndHandling = { context, promise };
    return promise;
  }

  /**
   * Attribute a media natural end to the room's shared video. Stable routes keep
   * the existing synchronous path; an opaque bangumi season route falls through
   * to one fresh page-bridge read shared by the adjacent `pause`/`ended` events.
   */
  function handleSharedVideoNaturalEnd(
    video: HTMLVideoElement,
    currentVideo: SharedVideo | null,
    endedAt: number,
  ): NaturalEndOutcome | Promise<NaturalEndOutcome> {
    const context = captureNaturalEndContext(video, endedAt);
    // The terminal `pause` owns the identity read for this media event. The host
    // may update the address bar to the next authoritative `ep` route before it
    // dispatches the adjacent `ended`; that destination identity must not bypass
    // the read already proving which episode produced the terminal pause.
    if (
      context !== null &&
      pendingNaturalEndHandling &&
      sameNaturalEndContext(pendingNaturalEndHandling.context, context)
    ) {
      return pendingNaturalEndHandling.promise;
    }
    if (hasSynchronousNaturalEndIdentity(currentVideo) || context === null) {
      return applySharedVideoNaturalEnd(video, currentVideo, endedAt);
    }
    return resolveSharedVideoNaturalEnd(context);
  }

  /**
   * Resolve the armed sharer end-of-video suppression once its window elapses.
   * If the marker is still set for the same shared URL and the player is still
   * the sharer parked at the end of that video, no autoplay-next followed: clear
   * the marker and broadcast the terminal paused state so peers and new joiners
   * stop seeing the shared video as playing. If anything moved on (handoff,
   * navigation, ownership change) the gate/reset already cleared it, so this is
   * a no-op beyond tidying the marker.
   */
  function settleSharerEndedSuppression(
    armedUrl: string,
    armedAt: number,
    video: HTMLVideoElement,
    confirmedVideo: SharedVideo,
  ): void {
    if (
      args.runtimeState.sharerEndedSuppressionUrl !== armedUrl ||
      args.runtimeState.sharerEndedSuppressionArmedAt !== armedAt
    ) {
      return;
    }
    // Require `ended` specifically: a genuine terminal end leaves the element
    // parked at `ended`, whereas any autoplay continuation (cross-video or
    // multi-part) clears it. This avoids flushing a spurious pause during a
    // slow handoff where the next episode is mid-load.
    const stillTerminalOnSameSharedVideo =
      getVideoElement() === video &&
      video.ended &&
      isLocalSharedSource() &&
      isCurrentVideoShared(confirmedVideo) &&
      args.normalizeUrl(confirmedVideo.url) === armedUrl;
    args.runtimeState.sharerEndedSuppressionUrl = null;
    args.runtimeState.sharerEndedSuppressionUntil = 0;
    args.runtimeState.sharerEndedSuppressionArmedAt = 0;
    if (!stillTerminalOnSameSharedVideo) {
      return;
    }
    args.debugLog(
      `Flushed sharer end-of-video paused state after no autoplay-next followed`,
    );
    // Tag the terminal paused as a natural end so peers update their state
    // without surfacing a misleading "paused" / "jumped to <end>" toast. This
    // also covers the slow-handoff case where the autoplay-next eventually
    // lands after the flush window (e.g. a recommend-autoplay countdown).
    void args.broadcastConfirmedPlayback(video, confirmedVideo, "pause", true);
  }

  function shouldReapplyHoldAfterSharedVideoEnd(
    video: HTMLVideoElement,
    currentVideo: SharedVideo | null,
  ): boolean {
    return Boolean(
      currentVideo &&
      isCurrentVideoShared(currentVideo) &&
      args.runtimeState.intendedPlayState !== "playing" &&
      args.runtimeState.suppressedLocalEndPauseUrl !== null &&
      monotonicNow() < args.runtimeState.suppressedLocalEndPauseUntil &&
      args.normalizeUrl(currentVideo.url) ===
        args.runtimeState.suppressedLocalEndPauseUrl &&
      monotonicNow() - args.runtimeState.lastUserGestureAt >=
        args.userGestureGraceMs &&
      !video.paused,
    );
  }

  function isKnownNonSharedVideo(currentVideo: SharedVideo | null): boolean {
    const activeSharedUrl = args.runtimeState.activeSharedUrl;
    return Boolean(
      currentVideo &&
      hasStableSharedVideoIdentity(currentVideo) &&
      activeSharedUrl &&
      !isUnstableSharedVideoUrl(activeSharedUrl) &&
      !isCurrentVideoShared(currentVideo),
    );
  }

  function hasUnconfirmedSharedVideoContext(
    currentVideo: SharedVideo | null,
  ): boolean {
    return Boolean(
      !currentVideo ||
      !hasStableSharedVideoIdentity(currentVideo) ||
      isUnstableSharedVideoUrl(args.runtimeState.activeSharedUrl),
    );
  }

  function shouldPreRecordNonSharedExplicitPlay(): boolean {
    const currentVideo = args.getSharedVideo();
    // Require a FRESH in-player gesture (not just any document-level one, and one
    // that postdates the forced pause): this is what authorizes manual play of a
    // non-shared video on a load-paused page, so a stray click elsewhere followed
    // by the page-load autoplay is not mistaken for the user pressing play.
    if (!hasFreshInPlayerPlayIntent() || !isKnownNonSharedVideo(currentVideo)) {
      return false;
    }

    // When the browser auto-seeks to a resume point and then auto-plays,
    // the play event is browser-initiated, not an explicit user play gesture.
    // Only block when the seek belongs to the CURRENT gesture
    // (lastUserGestureAt <= seek time), meaning no newer user gesture
    // has occurred since the seek.
    const lastAction = args.runtimeState.lastExplicitUserAction;
    if (
      lastAction?.kind === "seek" &&
      monotonicNow() - lastAction.at < args.userGestureGraceMs &&
      args.runtimeState.lastUserGestureAt <= lastAction.at
    ) {
      return false;
    }

    return true;
  }

  function preAuthorizeExplicitNonSharedPlay(): void {
    const currentVideo = args.getSharedVideo();
    const normalizedCurrentUrl = args.normalizeUrl(currentVideo?.url);
    if (!normalizedCurrentUrl || !isKnownNonSharedVideo(currentVideo)) {
      return;
    }

    rememberExplicitPlaybackAction("playing");
    args.runtimeState.explicitNonSharedPlaybackUrl = normalizedCurrentUrl;
    // The user has taken control of this resolved non-shared video, so the
    // "load paused" hold has done its job. Drop the autoplay-hold marker for it
    // and release the pause hold so a later transient `currentVideo === null`
    // blip (player rebuild / buffer recovery) cannot re-pause the playback the
    // user just authorized.
    if (args.runtimeState.nonSharerAutoplayHoldUrl === normalizedCurrentUrl) {
      args.runtimeState.nonSharerAutoplayHoldUrl = null;
    }
    args.runtimeState.pauseHoldUntil = 0;
  }

  /**
   * Hold a playing non-shared video paused (load paused). In a room EVERY
   * non-shared video must load paused — whether reached by an in-SPA autoplay
   * (carries `nonSharerAutoplayHoldUrl`) or by a full-page load / new tab /
   * bookmark / direct link (no marker, because the navigation watcher only sees
   * the initial URL as its baseline and never arms one). Pauses only when the
   * resolved `isKnownNonSharedVideo` identity is playing WITHOUT authorization — a
   * matching `explicitNonSharedPlaybackUrl` leaves it running. Deliberately NOT
   * gated on `intendedPlayState`: even if the room's own playing intent leaked onto
   * this non-shared page, the page is still not the shared video and must be held.
   *
   * A genuine in-player PLAY gesture (`shouldPreRecordNonSharedExplicitPlay`, which
   * requires a fresh in-player gesture AND excludes a seek-triggered autoplay)
   * authorizes it: persist that via `preAuthorizeExplicitNonSharedPlay` so a later
   * tick past the gesture grace does not re-pause the playback the user just
   * started. A bare in-player gesture that is actually a SEEK (dragging the
   * progress bar) does not qualify, so its post-seek autoplay is still held.
   *
   * Otherwise it arms the marker AND the pause hold so the transient-`null`
   * re-pause guard (`shouldReapplyPauseHoldForUnconfirmedSharedVideo`) keeps holding
   * through a brief player rebuild / bridge blip. Returns whether it paused.
   *
   * Invoked both on the `play`/`playing` event (immediate) and from the periodic
   * binding tick (so a non-shared video that was already playing before the room
   * state hydrated — its only `play` event having fired pre-hydration — is still
   * caught).
   */
  function enforceNonSharedLoadPause(video: HTMLVideoElement): boolean {
    if (
      video.paused ||
      !args.runtimeState.activeRoomCode ||
      !args.runtimeState.activeSharedUrl
    ) {
      return false;
    }
    const currentVideo = args.getSharedVideo();
    if (!isKnownNonSharedVideo(currentVideo)) {
      return false;
    }
    const normalizedCurrentUrl = args.normalizeUrl(currentVideo?.url);
    if (
      normalizedCurrentUrl === null ||
      args.runtimeState.explicitNonSharedPlaybackUrl === normalizedCurrentUrl
    ) {
      return false;
    }
    if (shouldPreRecordNonSharedExplicitPlay()) {
      // A genuine in-player play press (not a seek-triggered autoplay). Persist the
      // authorization so a later tick — once the gesture grace lapses — does not
      // re-pause the local video the user just started.
      preAuthorizeExplicitNonSharedPlay();
      return false;
    }

    args.runtimeState.intendedPlayState = "paused";
    args.runtimeState.nonSharerAutoplayHoldUrl = normalizedCurrentUrl;
    args.activatePauseHold(args.initialRoomStatePauseHoldMs);
    args.debugLog(
      "Forced pause for non-shared video autoplay (in room, load paused)",
    );
    const playbackContextGeneration =
      args.runtimeState.playbackContextGeneration;
    window.setTimeout(() => {
      // Re-check the premise before acting on it. This hold is decided on the
      // `play` event, but the navigation controller — the only layer that can
      // tell a sharer's own autoplay-next from an arrival at someone else's
      // video — classifies on a 400ms poll and can land in between. When it
      // does, it authorizes this URL and undoes the hold; an unconditional
      // pause here would then re-stop the very video the room is about to be
      // advanced to, with nothing left to revert it (the classification for
      // this navigation has already run).
      if (
        args.runtimeState.explicitNonSharedPlaybackUrl === normalizedCurrentUrl
      ) {
        args.debugLog(
          `Dropped load-pause hold for ${normalizedCurrentUrl}; it was authorized before the pause landed`,
        );
        return;
      }
      // The navigation reset clears this marker before the queued callback can
      // run. A reused <video> element may already be showing the room's shared
      // video by then, so the captured element and URL are not enough to prove
      // this callback still owns a pause. Only the hold that armed this exact
      // callback may let it act; a cleared or replaced marker makes it stale.
      if (
        playbackContextGeneration !==
          args.runtimeState.playbackContextGeneration ||
        getVideoElement() !== video ||
        args.runtimeState.nonSharerAutoplayHoldUrl !== normalizedCurrentUrl
      ) {
        args.debugLog(
          `Dropped stale load-pause for ${normalizedCurrentUrl}; its hold no longer owns the current page`,
        );
        return;
      }
      forcePauseVideo({
        runtimeState: args.runtimeState,
        video,
        getMonotonicNow: monotonicNow,
      });
    }, 0);
    return true;
  }

  function forcePauseWhileWaitingForInitialRoomState(
    video: HTMLVideoElement,
  ): boolean {
    const currentVideo = args.getSharedVideo();
    if (isKnownNonSharedVideo(currentVideo)) {
      return false;
    }

    if (
      !shouldForcePauseWhileWaitingForInitialRoomState({
        activeRoomCode: args.runtimeState.activeRoomCode,
        pendingRoomStateHydration: awaitingPlayback(
          args.runtimeState.playbackPhase,
        ),
        videoPaused: video.paused,
      })
    ) {
      return false;
    }

    args.debugLog(
      `Suppressed page autoplay while waiting for initial room state of ${args.runtimeState.activeRoomCode}`,
    );
    args.runtimeState.intendedPlayState = "paused";
    const roomCode = args.runtimeState.activeRoomCode;
    queuePauseIfCurrent(video, () => {
      const latestCurrentVideo = args.getSharedVideo();
      return (
        args.runtimeState.activeRoomCode === roomCode &&
        !isKnownNonSharedVideo(latestCurrentVideo) &&
        shouldForcePauseWhileWaitingForInitialRoomState({
          activeRoomCode: args.runtimeState.activeRoomCode,
          pendingRoomStateHydration: awaitingPlayback(
            args.runtimeState.playbackPhase,
          ),
          videoPaused: video.paused,
        })
      );
    });
    return true;
  }

  function shouldReapplyPauseHoldForUnconfirmedSharedVideo(
    currentVideo: SharedVideo | null,
  ): boolean {
    if (
      !args.runtimeState.activeRoomCode ||
      !args.runtimeState.activeSharedUrl ||
      monotonicNow() >= args.runtimeState.pauseHoldUntil
    ) {
      return false;
    }

    if (
      args.runtimeState.intendedPlayState !== "paused" &&
      args.runtimeState.intendedPlayState !== "buffering"
    ) {
      return false;
    }

    // While the page bridge has not yet produced `currentVideo`, every play —
    // including one carrying a fresh user gesture — is re-paused. We cannot
    // distinguish a real play-button press from a stray document-level gesture
    // (the tracker records any `pointerdown`/`click`/`keydown`) followed by the
    // page's own delayed autoplay, and there is no resolved video to anchor an
    // authorization on. So the "load paused" hold stays in force until the bridge
    // resolves the URL; manual play is honored only afterwards, via
    // `preAuthorizeExplicitNonSharedPlay`, which has a concrete
    // `isKnownNonSharedVideo` anchor.
    return hasUnconfirmedSharedVideoContext(currentVideo);
  }

  function forcePauseOnNonSharedPage(video: HTMLVideoElement): boolean {
    if (
      !args.runtimeState.activeRoomCode ||
      !args.runtimeState.activeSharedUrl
    ) {
      return false;
    }
    if (isUnstableSharedVideoUrl(args.runtimeState.activeSharedUrl)) {
      args.runtimeState.explicitNonSharedPlaybackUrl = null;
      args.runtimeState.lastNonSharedGuardUrl = null;
      return false;
    }

    const currentVideo = args.getSharedVideo();
    const normalizedCurrentUrl = args.normalizeUrl(currentVideo?.url);
    if (!currentVideo) {
      // The page bridge transiently returns no current video (player rebuild /
      // buffer recovery) without any real navigation. Do NOT clear
      // `explicitNonSharedPlaybackUrl` here: dropping the authorization on such a
      // blip would let a later autoplay-next off this manually-played video go
      // unclassified by the navigation controller (no
      // `previousExplicitNonSharedPlaybackUrl`), autoplaying the next episode. A
      // genuine navigation clears it via the navigation reset; a manual pause
      // clears it in `onPause`.
      return false;
    }
    if (!hasStableSharedVideoIdentity(currentVideo)) {
      args.runtimeState.explicitNonSharedPlaybackUrl = null;
      args.runtimeState.lastNonSharedGuardUrl = null;
      return false;
    }

    if (
      normalizedCurrentUrl &&
      normalizedCurrentUrl !== args.runtimeState.activeSharedUrl &&
      normalizedCurrentUrl !== args.runtimeState.lastNonSharedGuardUrl
    ) {
      args.runtimeState.lastNonSharedGuardUrl = normalizedCurrentUrl;
      args.runtimeState.lastExplicitPlaybackAction = null;
    } else if (
      !normalizedCurrentUrl ||
      normalizedCurrentUrl === args.runtimeState.activeSharedUrl
    ) {
      args.runtimeState.lastNonSharedGuardUrl = null;
    }

    const decision = evaluateNonSharedPageGuard({
      activeRoomCode: args.runtimeState.activeRoomCode,
      activeSharedUrl: args.runtimeState.activeSharedUrl,
      normalizedCurrentUrl,
      videoPaused: video.paused,
      explicitNonSharedPlaybackUrl:
        args.runtimeState.explicitNonSharedPlaybackUrl,
      lastExplicitPlaybackAction: args.runtimeState.lastExplicitPlaybackAction,
      now: monotonicNow(),
      userGestureGraceMs: args.userGestureGraceMs,
    });

    if (
      !normalizedCurrentUrl ||
      normalizedCurrentUrl === args.runtimeState.activeSharedUrl
    ) {
      args.runtimeState.explicitNonSharedPlaybackUrl = null;
      return false;
    }

    args.runtimeState.explicitNonSharedPlaybackUrl =
      decision.nextExplicitNonSharedPlaybackUrl;
    if (decision.shouldPause) {
      args.debugLog(
        `Ignored non-shared playback guard for ${currentVideo.url}`,
      );
    }
    return decision.shouldPause;
  }

  function attachPlaybackListeners(): void {
    const video = getVideoElement();
    if (!video) {
      return;
    }

    const guardUnexpectedResume = () => {
      const currentVideo = args.getSharedVideo();
      const recentSeekWithoutNewGestureAt =
        getRecentExplicitSeekWithoutNewGestureAt();
      const shouldBlockSeekTriggeredAutoplay =
        currentVideo &&
        isCurrentVideoShared(currentVideo) &&
        args.runtimeState.intendedPlayState !== "playing" &&
        recentSeekWithoutNewGestureAt !== null;

      if (shouldBlockSeekTriggeredAutoplay) {
        args.debugLog(
          `Forced pause reapplied after seek-triggered autoplay intended=${args.runtimeState.intendedPlayState}`,
        );
        args.runtimeState.lastExplicitUserAction = null;
        args.runtimeState.explicitSeekOriginPlayState = null;
        args.runtimeState.lastExplicitPlaybackAction = null;
        const blockedUrl = args.normalizeUrl(currentVideo?.url);
        const gestureAtWhenBlocked = args.runtimeState.lastUserGestureAt;
        queuePauseIfCurrent(video, () => {
          const latestCurrentVideo = args.getSharedVideo();
          return (
            blockedUrl !== null &&
            args.runtimeState.intendedPlayState !== "playing" &&
            args.runtimeState.lastUserGestureAt === gestureAtWhenBlocked &&
            isCurrentVideoShared(latestCurrentVideo) &&
            args.normalizeUrl(latestCurrentVideo?.url) === blockedUrl
          );
        });
        return true;
      }

      if (shouldReapplyHoldAfterSharedVideoEnd(video, currentVideo)) {
        // The non-sharer's player resumed right after we held it at the shared
        // video's natural end. This is local multi-part autoplay continuing in
        // the same element (no URL change for the navigation controller to
        // catch), so re-pause it to keep the non-sharer from running ahead of
        // the room.
        args.debugLog(
          `Re-paused non-sharer multi-part autoplay after shared video natural end`,
        );
        queuePauseIfCurrent(video, () =>
          shouldReapplyHoldAfterSharedVideoEnd(video, args.getSharedVideo()),
        );
        return true;
      }

      if (
        currentVideo &&
        isCurrentVideoShared(currentVideo) &&
        args.hasRecentRemoteStopIntent(currentVideo.url) &&
        args.runtimeState.intendedPlayState !== "playing" &&
        !hasRecentUserGestureInPlayer()
      ) {
        args.debugLog(
          `Forced pause hold reapplied after unexpected resume intended=${args.runtimeState.intendedPlayState}`,
        );
        const remoteStopUrl = args.normalizeUrl(currentVideo.url);
        const gestureAtWhenBlocked =
          args.runtimeState.lastUserGestureInPlayerAt;
        queuePauseIfCurrent(video, () => {
          const latestCurrentVideo = args.getSharedVideo();
          return (
            remoteStopUrl !== null &&
            args.runtimeState.intendedPlayState !== "playing" &&
            args.runtimeState.lastUserGestureInPlayerAt ===
              gestureAtWhenBlocked &&
            isCurrentVideoShared(latestCurrentVideo) &&
            args.normalizeUrl(latestCurrentVideo?.url) === remoteStopUrl &&
            args.hasRecentRemoteStopIntent(latestCurrentVideo?.url ?? "")
          );
        });
        return true;
      }

      if (shouldReapplyPauseHoldForUnconfirmedSharedVideo(currentVideo)) {
        args.debugLog(
          `Forced pause hold reapplied for unconfirmed shared video context intended=${args.runtimeState.intendedPlayState}`,
        );
        args.runtimeState.explicitNonSharedPlaybackUrl = null;
        args.runtimeState.lastNonSharedGuardUrl = null;
        queuePauseIfCurrent(video, () =>
          shouldReapplyPauseHoldForUnconfirmedSharedVideo(
            args.getSharedVideo(),
          ),
        );
        return true;
      }

      // While the page bridge has not resolved `currentVideo`, a play on a held
      // non-shared page is force-paused by
      // `shouldReapplyPauseHoldForUnconfirmedSharedVideo` — but only while the
      // pause hold (`pauseHoldUntil`, ~`initialRoomStatePauseHoldMs`) is still
      // active. We deliberately do NOT keep pausing past that bound: if the bridge
      // never produces a current video (script/ad stage stuck or bridge failure),
      // an unbounded hold would trap the user in "load paused" forever with no way
      // to manually play this local video. After the hold window elapses we stop
      // forcing pause on the still-unresolved page, accepting that a late
      // page-load autoplay may then start — that is the bounded escape hatch for a
      // genuine manual play the user makes once the hold has expired.

      if (forcePauseOnNonSharedPage(video)) {
        // `forcePauseOnNonSharedPage` only suppresses the broadcast; it does not
        // stop the local element. Hold the non-shared video paused (load paused) —
        // unless a genuine in-player PLAY gesture authorizes it, which
        // `enforceNonSharedLoadPause` persists via `preAuthorizeExplicitNonSharedPlay`.
        // It uses `shouldPreRecordNonSharedExplicitPlay` (fresh in-player gesture AND
        // not a seek-triggered autoplay), so a progress-bar drag whose `seeking`
        // preceded this `play` is NOT mistaken for a play press and stays held.
        enforceNonSharedLoadPause(video);
        return true;
      }
      if (forcePauseWhileWaitingForInitialRoomState(video)) {
        return true;
      }
      return false;
    };

    const boundNewElement = bindVideoElement({
      video,
      isCurrent: () => getVideoElement() === video,
      onPlay: () => {
        if (shouldPreRecordNonSharedExplicitPlay()) {
          preAuthorizeExplicitNonSharedPlay();
        }
        if (guardUnexpectedResume()) {
          return;
        }
        clearActivePauseClassification(video);
        rememberExplicitPlaybackAction("playing");
        rememberExplicitUserAction("play");
        scheduleBroadcast(video, "play", 180);
      },
      onPause: () => {
        args.runtimeState.pendingPlaybackDrift = null;
        const currentVideo = args.getSharedVideo();
        const continueOrdinaryPause = () => {
          if (hasRecentUserGesture()) {
            args.cancelActiveSoftApply(video, "pause");
          }
          const now = monotonicNow();
          const recentBufferSignal =
            args.runtimeState.lastBufferSignalAt > 0 &&
            now - args.runtimeState.lastBufferSignalAt <
              args.bufferSignalWindowMs;
          const userInitiatedPause =
            hasRecentUserGesture() &&
            args.runtimeState.lastUserGestureAt >
              args.runtimeState.lastForcedPauseAt;
          // A player rebuilding its media element produces a stall the user never
          // asked for, but no `waiting`/`stalled` precedes it. When the rebuilt
          // element is bound early enough to still catch its `pause`, the recent
          // (re)bind is the only evidence available — treat it as a buffer signal
          // in its own right. (When we bind too late to see the `pause` at all,
          // `classifyUnobservedPauseAsBuffer` covers the same stall instead.)
          const recentVideoRebind =
            args.runtimeState.lastVideoElementBoundAt > 0 &&
            now - args.runtimeState.lastVideoElementBoundAt <
              args.videoRebindBufferSignalMs;
          // Ownership belongs to the exact pause effect on this exact element and
          // player session. `lastForcedPauseAt` remains a durable gesture fence,
          // so it cannot answer this lifecycle question after a resume or rebind.
          const forcedPauseOwnsTransition = isExtensionOwnedActivePause({
            runtimeState: args.runtimeState,
            video,
          });
          // When applying a remote `paused`, we hard-seek then call `video.pause()`.
          // The seek trips a `waiting` event milliseconds before the `pause`, so the
          // buffer-signal window will look "fresh" even though no real stall occurred.
          // Classifying this as buffer-induced would (a) escape the programmatic
          // suppression (signature=paused vs broadcast=buffering) and leak the
          // applied state back out, and (b) record lastLocalIntent=buffering,
          // which blocks the peer's next `playing` via local-intent-guard for up
          // to LOCAL_INTENT_GUARD_MS — the visible "resume takes a few seconds"
          // symptom after a remote pause→play.
          const bufferInduced =
            !isInsideProgrammaticPausedWindow(now) &&
            (recentBufferSignal || recentVideoRebind) &&
            !forcedPauseOwnsTransition &&
            !userInitiatedPause;
          if (!forcedPauseOwnsTransition) {
            args.runtimeState.pauseStartedAt = now;
          }
          args.runtimeState.pauseClassifiedAsBuffer = bufferInduced;
          clearBufferUpgradeTimer();
          if (bufferInduced) {
            armBufferPauseUpgrade(video);
          }
          rememberExplicitPlaybackAction("paused");
          rememberExplicitUserAction("pause");
          // Deauthorize the non-shared video the user paused — UNLESS this `pause`
          // is the natural end of the video (the browser fires `pause` immediately
          // before `ended`). At a natural end the player is about to autoplay the
          // next episode; the navigation controller classifies that autoplay-next as
          // a user-driven local navigation (load paused) via
          // `previousExplicitNonSharedPlaybackUrl`, but it only sees the SPA URL
          // change AFTER this handler runs. Clearing the authorization here would
          // make that classification fail and let the next episode autoplay, so keep
          // it until the navigation reset replaces it.
          if (
            !video.ended &&
            currentVideo &&
            args.normalizeUrl(currentVideo.url) ===
              args.runtimeState.explicitNonSharedPlaybackUrl
          ) {
            args.runtimeState.explicitNonSharedPlaybackUrl = null;
          }
          scheduleBroadcast(video, "pause", 120);
        };

        if (!video.ended) {
          continueOrdinaryPause();
          return;
        }

        // Browsers dispatch this `pause` immediately before `ended`. The pause
        // cannot be broadcast until a fresh page-bridge read has had the chance
        // to prove that an opaque season route is still playing the room's
        // shared episode; otherwise the room is flipped to paused before the
        // autoplay-next handoff. The adjacent `ended` event reuses the same
        // in-flight classification.
        const outcome = handleSharedVideoNaturalEnd(
          video,
          currentVideo,
          monotonicNow(),
        );
        if (typeof outcome === "string") {
          if (outcome === "unsuppressed") {
            continueOrdinaryPause();
          }
          return;
        }
        void outcome.then((resolvedOutcome) => {
          if (resolvedOutcome === "unsuppressed") {
            continueOrdinaryPause();
          }
        });
      },
      onWaiting: () => {
        args.runtimeState.pendingPlaybackDrift = null;
        args.runtimeState.lastBufferSignalAt = monotonicNow();
        scheduleBroadcast(video, "waiting");
      },
      onStalled: () => {
        args.runtimeState.pendingPlaybackDrift = null;
        args.runtimeState.lastBufferSignalAt = monotonicNow();
        scheduleBroadcast(video, "stalled");
      },
      onLoadedMetadata: () => {
        args.runtimeState.pendingPlaybackDrift = null;
        if (!forcePauseWhileWaitingForInitialRoomState(video)) {
          args.applyPendingPlaybackApplication(video);
        }
      },
      onCanPlay: () => {
        if (!forcePauseWhileWaitingForInitialRoomState(video)) {
          args.applyPendingPlaybackApplication(video);
        }
        scheduleBroadcast(video, "canplay", 120);
      },
      onPlaying: () => {
        if (shouldPreRecordNonSharedExplicitPlay()) {
          preAuthorizeExplicitNonSharedPlay();
        }
        if (guardUnexpectedResume()) {
          return;
        }
        clearActivePauseClassification(video);
        rememberExplicitPlaybackAction("playing");
        rememberExplicitUserAction("play");
        scheduleBroadcast(video, "playing", 180);
      },
      onSeeking: () => {
        args.runtimeState.pendingPlaybackDrift = null;
        // Consume the matching write once, even on mismatch or remote apply.
        const press = args.runtimeState.playerPointer;
        const input = press?.seek;
        if (press) press.seek = null;
        const pointerSeek =
          !!input &&
          press?.video === video &&
          input.at >= args.runtimeState.programmaticApplyAt &&
          monotonicNow() - input.at < args.userGestureGraceMs &&
          Math.abs(input.position - video.currentTime) < 0.05;
        if (pointerSeek || hasRecentUserGesture()) {
          args.cancelActiveSoftApply(video, "seek");
        }
        rememberExplicitUserAction("seek", pointerSeek);
        scheduleBroadcast(video, "seeking");
      },
      onSeeked: () => {
        if (hasRecentUserGesture()) {
          args.cancelActiveSoftApply(video, "seek");
        }
        // Renew only the seek that is still current. Its completion extends the
        // guard against browser autoplay after a paused scrub, while a `seeked`
        // delayed by the decoder cannot overwrite a newer play/pause/rate
        // action. A forced pause likewise invalidates the preceding seek.
        const previousAction = args.runtimeState.lastExplicitUserAction;
        if (
          previousAction?.kind === "seek" &&
          previousAction.at > args.runtimeState.lastForcedPauseAt
        ) {
          rememberExplicitUserAction("seek");
        }
        scheduleBroadcast(video, "seeked", 120);
      },
      onRateChange: () => {
        if (!shouldTreatRateChangeAsProgrammatic(video)) {
          args.runtimeState.pendingPlaybackDrift = null;
          rememberExplicitUserAction("ratechange");
          // Drop the rate-catch-up session (without restoring its stale snapshot
          // rate) only on a genuine IN-PLAYER gesture. shouldTreatRateChange...
          // is now reliable (signature urls are normalized), but as defense in
          // depth we still require strong rate-change evidence: a document-level
          // gesture (lastUserGestureAt — refreshed by any page click / popstate)
          // does not mean the user changed speed, whereas an in-player gesture
          // (pointer in the player / play-toggle key, as the speed menu is) does.
          // This prevents a stray page click near our own catch-up ratechange
          // from cancelling the self-restore and leaving the temporary rate stuck.
          //
          // The speed MENU is a pointer inside the player, so the predicate above
          // already covers it. A KEYBOARD speed shortcut is not an in-player
          // gesture (`isGestureInsidePlayer` counts only play-toggle keys), which
          // is what `isRateControlGesture` is for — a signal kept deliberately
          // separate so speed keys never authorize playback on a "load paused"
          // page.
          //
          // Both branches are POSITIVE evidence about the input. Do NOT replace
          // them by inferring the takeover from "the element's rate is not the one
          // the catch-up wrote": the player resets the live rate by itself while
          // recovering from a stall, and `rememberExplicitUserAction` above
          // records kind=`ratechange` off the EVENT type plus ANY recent
          // document-level gesture, so neither separates the two. A false
          // positive cancels as `user-ratechange`, which SKIPS the restore and
          // strands the elevated `defaultPlaybackRate` (see
          // `cancelActiveSoftApply`).
          if (hasRecentUserGestureInPlayer() || hasRecentRateControlGesture()) {
            args.cancelActiveSoftApply(video, "user-ratechange");
          }
        }
        scheduleBroadcast(video, "ratechange", 120);
      },
      onEnded: () => {
        args.runtimeState.pendingPlaybackDrift = null;
        // DIAGNOSTIC: confirm the natural-end event actually fires. A seek to
        // the very end can make Bilibili's multipart player advance to the next
        // part without an `ended`, so the end-suppression marker is never armed.
        const currentVideo = args.getSharedVideo();
        args.debugLog(
          `onEnded fired (ended=${video.ended} currentTime=${video.currentTime.toFixed(2)} resolved=${args.normalizeUrl(currentVideo?.url)})`,
        );
        const outcome = handleSharedVideoNaturalEnd(
          video,
          currentVideo,
          monotonicNow(),
        );
        if (typeof outcome !== "string") {
          void outcome;
        }
      },
      onTimeUpdate: () => {
        clearActivePauseIfPlaying(video);
        args.maintainActiveSoftApply(video);
        if (
          progressSampleDue(
            video.paused,
            monotonicNow() - args.getLastBroadcastAt(),
          )
        ) {
          void args.broadcastPlayback(video, "timeupdate");
        }
      },
    });

    if (boundNewElement) {
      args.runtimeState.pendingPlaybackDrift = null;
      if (
        !video.paused ||
        (args.runtimeState.pauseStartedAt > 0 &&
          !isExtensionOwnedActivePause({
            runtimeState: args.runtimeState,
            video,
          }))
      ) {
        clearActivePauseClassification(video);
      }
      // A *replacement* element (the player rebuilt itself) is indistinguishable
      // here from the first bind on a freshly loaded page; both leave an element
      // whose paused state we never observed transitioning. The pause
      // classifiers use this timestamp to avoid reporting either as a user pause.
      args.runtimeState.lastVideoElementBoundAt = monotonicNow();
      // This poll is the one place that learns a `<video>` exists. Hydration
      // used to discover it by polling `document.querySelector("video")` on its
      // own 350ms timer — the same query this loop already runs at 250ms — and
      // every one of those passes also hit the server (#229). Telling it here
      // removes the duplicate poller instead of slowing it down.
      args.onVideoElementBound?.();
    }
  }

  return {
    start() {
      attachPlaybackListeners();
      if (videoBindingTimer === null) {
        videoBindingTimer = window.setInterval(() => {
          attachPlaybackListeners();
          // Safety net: hold a non-shared video that was ALREADY playing when the
          // room state hydrated (its only `play`/`playing` fired before hydration,
          // so the event-driven hold never ran) and re-pause after a transient
          // bridge blip. Cheap — returns early unless a known non-shared video is
          // actually playing unauthorized in a room.
          const video = getVideoElement();
          if (video) {
            enforceNonSharedLoadPause(video);
          }
        }, args.videoBindIntervalMs);
      }
    },
    attachPlaybackListeners,
    getPendingNaturalEndResolution() {
      return pendingNaturalEndHandling?.promise ?? null;
    },
    destroy() {
      destroyed = true;
      for (const { timer } of followUps.values()) window.clearTimeout(timer);
      followUps.clear();
      pendingNaturalEndHandling = null;
      if (videoBindingTimer !== null) {
        window.clearInterval(videoBindingTimer);
        videoBindingTimer = null;
      }
      clearBufferUpgradeTimer();
      clearSharerEndedFlushTimer();
    },
  };
}
