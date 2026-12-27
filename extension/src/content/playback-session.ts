import {
  GESTURE_NEVER_AT,
  invalidatePlaybackContext,
  invalidatePlayerSession,
  type ContentRuntimeState,
} from "./runtime-state";

// The room and player have separate lifetimes. "deferred" means the first
// snapshot reached this page but its pause is still being filtered. Only
// "restoring" has a previous membership whose offline gestures must expire.
export type PlaybackPhase =
  "idle" | "loading" | "resolving" | "deferred" | "restoring" | "ready";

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
      return phase === "loading" || phase === "resolving" ? "deferred" : phase;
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

export function needsInitialSnapshot(phase: PlaybackPhase): boolean {
  // A deferred pause has its own timer. A rejoin is refreshed by the
  // background on its new socket. Neither should start a page retry loop.
  return phase === "loading" || phase === "resolving";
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
