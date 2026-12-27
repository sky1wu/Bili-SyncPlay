import {
  GESTURE_NEVER_AT,
  invalidatePlaybackContext,
  invalidatePlayerSession,
  type ContentRuntimeState,
} from "./runtime-state";

// A pause can be deferred both during page resolution and during normal
// playback. The actual deferred frame owns that wait, not a second phase.
export type PlaybackPhase =
  "idle" | "loading" | "resolving" | "restoring" | "ready";

export type SnapshotOutcome =
  "applied" | "pause-deferred" | "player-unavailable";

type PlaybackEvent =
  "left" | "entered" | "navigated" | "member-lost" | SnapshotOutcome;

export function nextPlaybackPhase(
  phase: PlaybackPhase,
  event: PlaybackEvent,
): PlaybackPhase {
  switch (event) {
    case "left":
      return "idle";
    case "entered":
      return "loading";
    case "navigated":
      if (phase === "restoring") return phase;
      return phase === "ready" || phase === "resolving"
        ? "resolving"
        : "loading";
    case "player-unavailable":
      return phase === "loading" ? "resolving" : phase;
    case "pause-deferred":
      return phase;
    case "member-lost":
      return "restoring";
    case "applied":
      return "ready";
  }
}

export function transitionPlayback(
  state: ContentRuntimeState,
  event: PlaybackEvent,
): void {
  const previous = state.playbackPhase;
  const next = nextPlaybackPhase(previous, event);
  if (previous === "restoring" && next === "ready") {
    // A completed rejoin retires callbacks and player gestures from the
    // offline period. Keep the document gesture that can veto navigation.
    invalidatePlaybackContext(state);
    state.lastUserGestureInPlayerAt = GESTURE_NEVER_AT;
    state.lastRateControlGestureAt = GESTURE_NEVER_AT;
    state.lastExplicitPlaybackAction = null;
    state.lastExplicitUserAction = null;
    state.explicitSeekOriginPlayState = null;
  }
  state.playbackPhase = next;
}

export function awaitingPlayback(phase: PlaybackPhase): boolean {
  return phase !== "idle" && phase !== "ready";
}

export function needsInitialSnapshot(
  state: Pick<
    ContentRuntimeState,
    "playbackPhase" | "deferredRemotePausedState"
  >,
): boolean {
  // A queued pause already has a timer. As soon as it is cancelled, a
  // still-unresolved page can request the initial snapshot again.
  return (
    !state.deferredRemotePausedState &&
    (state.playbackPhase === "loading" || state.playbackPhase === "resolving")
  );
}

// A gesture can bridge a page transition, but cannot authorize a write
// while identity or the initial playback baseline is still unavailable.
export function playbackPermission(
  phase: PlaybackPhase,
  recentGesture: boolean,
): "local" | "before-hydration" | "hydration-gate" | "gesture" | "open" {
  if (phase === "idle") return "local";
  if (phase === "ready") return "open";
  if (phase === "resolving")
    return recentGesture ? "gesture" : "hydration-gate";
  return "before-hydration";
}

// The room and URL can survive a DOM player replacement. The same element
// can also survive a navigation or a rejoin. Delayed work needs both checks.
export function capturePlaybackTarget(
  state: ContentRuntimeState,
  video: HTMLVideoElement,
  getVideoElement: () => HTMLVideoElement | null,
): () => boolean {
  const {
    playbackContextGeneration,
    playerSessionGeneration,
    activeRoomCode,
    activeSharedUrl,
    localMemberId,
  } = state;
  return () =>
    state.playbackContextGeneration === playbackContextGeneration &&
    state.playerSessionGeneration === playerSessionGeneration &&
    state.activeRoomCode === activeRoomCode &&
    state.activeSharedUrl === activeSharedUrl &&
    state.localMemberId === localMemberId &&
    getVideoElement() === video;
}

export function currentLocalIntent(state: ContentRuntimeState) {
  const intent = state.pendingLocalIntent;
  return intent?.isCurrent() ? intent : null;
}

function clearRoomScopedSharedVideoState(state: ContentRuntimeState): void {
  state.activeSharedUrl = null;
  state.activeSharedByMemberId = null;
  state.pendingAutoShareTargetUrl = null;
  state.resolvedSharedVideoUrl = null;
  state.explicitNonSharedPlaybackUrl = null;
  state.suppressedLocalEndPauseUrl = null;
  state.suppressedLocalEndPauseUntil = 0;
  state.sharedVideoNaturalEndUrl = null;
  state.sharedVideoNaturalEndAt = 0;
  state.nonSharerAutoplayHoldUrl = null;
  state.lastNonSharedGuardUrl = null;
  state.postNavigationAnchorSharedUrl = null;
  state.postNavigationAnchorSetAt = 0;
}

/** Both worker status and page reads enter through the same membership boundary. */
export function setRoomMembership(
  state: ContentRuntimeState,
  roomCode: string | null,
  memberId: string | null,
  effects: {
    resetPlaybackDelivery(): void;
    resetPlaybackSyncState(reason: string): void;
    resetHydrationRetry(): void;
  },
): void {
  const previous = state.activeRoomCode;
  const roomChanged = previous !== roomCode;
  if (!roomCode) {
    transitionPlayback(state, "left");
  } else if (roomChanged) {
    // A push can establish the initial baseline before the status message.
    if (state.activeRoomCode || state.playbackPhase === "idle")
      transitionPlayback(state, "entered");
  } else if (state.localMemberId && state.localMemberId !== memberId) {
    effects.resetPlaybackDelivery();
    transitionPlayback(state, "member-lost");
  }
  if (roomChanged || state.localMemberId !== memberId)
    state.pendingPlaybackDrift = null;
  state.activeRoomCode = roomCode;
  state.localMemberId = memberId;
  if (roomChanged) invalidatePlayerSession(state);

  if (!roomCode || (previous && roomChanged)) {
    if (previous)
      effects.resetPlaybackSyncState(
        roomCode
          ? `room changed ${previous} -> ${roomCode}`
          : `room cleared from ${previous}`,
      );
    // Retiring a room also retires its backoff and its timer slot. A read
    // can observe a leave before the next status notification.
    effects.resetHydrationRetry();
    clearRoomScopedSharedVideoState(state);
  }
}
