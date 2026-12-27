import type { PlayerPointer } from "./gesture-tracker";
import type { PlaybackState, RoomState } from "@bili-syncplay/protocol";
import type { PendingPlaybackDrift } from "./playback-drift-filter";

/**
 * "This never happened" for a gesture timestamp measured on the content
 * script's MONOTONIC clock (`performance.now()`, zero at document start).
 *
 * It cannot be `0`. Every reader of these fields asks an elapsed-time question
 * — `now - at >= graceMs` ("no recent gesture") or `now - at < graceMs` ("a
 * gesture just happened") — and under the epoch clock these fields used before
 * #231/#233 the `0` sentinel answered both correctly, because `Date.now() - 0`
 * is ~56 years. On the monotonic clock `0` is *document start*, so for the
 * first `graceMs` of every page `now - 0 < graceMs`: every guard reads "the
 * user just did something" and the whole load-paused protection is off exactly
 * when a fresh page is autoplaying. `-Infinity` restores "infinitely long ago"
 * under both polarities, and stays correct however the guard is phrased.
 *
 * Use {@link hasGestureBeenRecorded} rather than `at > 0` to test for presence.
 */
export const GESTURE_NEVER_AT = Number.NEGATIVE_INFINITY;

/** Whether a gesture timestamp holds a real observation (see {@link GESTURE_NEVER_AT}). */
export function hasGestureBeenRecorded(at: number): boolean {
  return Number.isFinite(at);
}

export interface FestivalVideoSnapshot {
  videoId: string;
  url: string;
  title: string;
  updatedAt: number;
}

export interface ExplicitPlaybackAction {
  playState: "playing" | "paused";
  at: number;
}

export interface SuppressedRemotePlayback {
  until: number;
  url: string;
  playState: PlaybackState["playState"];
  currentTime: number;
  playbackRate: number;
}

export interface RecentRemotePlayingIntent {
  until: number;
  url: string;
  currentTime: number;
}

export type LocalPlaybackEventSource =
  | "play"
  | "pause"
  | "waiting"
  | "stalled"
  | "loadedmetadata"
  | "canplay"
  | "playing"
  | "seeking"
  | "seeked"
  | "ratechange"
  | "timeupdate"
  | "manual";

export type ExplicitUserActionKind = "play" | "pause" | "seek" | "ratechange";

export interface ExplicitUserAction {
  kind: ExplicitUserActionKind;
  at: number;
}

export interface ProgrammaticPlaybackSignature {
  url: string;
  playState: PlaybackState["playState"];
  currentTime: number;
  playbackRate: number;
}

export type ProgrammaticApplyScope = "all" | "ratechange";

export type PendingLocalPlaybackOverrideKind = "seek" | "ratechange";

export interface PendingLocalPlaybackOverride {
  kind: PendingLocalPlaybackOverrideKind;
  url: string;
  seq: number | null;
  expiresAt: number;
  targetTime?: number;
  playbackRate?: number;
}

export interface ContentRuntimeState {
  localMemberId: string | null;
  rttMs: number | null;
  lastLocalPlaybackVersion: { serverTime: number; seq: number } | null;
  pendingLocalPlaybackOverride: PendingLocalPlaybackOverride | null;
  activeSharedUrl: string | null;
  activeSharedByMemberId: string | null;
  activeRoomCode: string | null;
  hydrationReady: boolean;
  hasReceivedInitialRoomState: boolean;
  pendingRoomStateHydration: boolean;
  /**
   * Invalidates delayed work that captured an older ROOM playback context —
   * anything decided from the room's shared video, such as a queued load-pause
   * or a broadcast in flight. A shared-url switch bumps it, because the decision
   * that scheduled that work is the thing that just went stale.
   */
  playbackContextGeneration: number;
  /**
   * Invalidates delayed work whose premise is "this page's `<video>` element,
   * inside THIS membership of a room".
   *
   * Deliberately separate from [[playbackContextGeneration]] in both directions,
   * because those two answer different questions:
   *
   * - A room-level shared-url switch does not end the pause the element is
   *   sitting in. Sharing your own video always switches the shared url, so
   *   pinning the buffer-pause upgrade to the room counter killed it on every
   *   share and left the room on a stale `buffering` (#258).
   * - But joining, leaving or switching rooms DOES end the session that work was
   *   scheduled for, even though the page never changed. Comparing the room
   *   *code* instead is not enough: `ROOM01 → null → ROOM01` inside the window
   *   restores the captured value, and the pre-leave pause would be published
   *   into the new session.
   *
   * Bumped by [[resetUserGestureState]] (a real navigation) and by every change
   * of `activeRoomCode` (a new membership), through [[invalidatePlayerSession]].
   */
  playerSessionGeneration: number;
  playerPointer: PlayerPointer | null;
  intendedPlayState: PlaybackState["playState"];
  intendedPlaybackRate: number;
  // The worker may still be deciding whether to forward a gesture. Keep
  // that attempt separate so its rejection cannot erase a prior pause.
  pendingLocalIntent: {
    at: number;
    playState: PlaybackState["playState"];
    missedRoomState: boolean;
  } | null;
  lastLocalIntentAt: number;
  lastLocalIntentPlayState: PlaybackState["playState"] | null;
  /**
   * Timestamp of the most recent document-level user gesture.
   * {@link GESTURE_NEVER_AT} means never.
   */
  lastUserGestureAt: number;
  /**
   * Timestamp of the most recent user gesture that lands inside the video player
   * (a pointer/touch on the player container, or a play-toggle key) — a genuine
   * intent to control playback, as opposed to a stray click on blank space / a
   * popup that the document-level `lastUserGestureAt` also records. Used to
   * authorize manual playback of a non-shared video on a "load paused" page so a
   * stray gesture cannot wave the page-load autoplay through.
   * {@link GESTURE_NEVER_AT} means never.
   */
  lastUserGestureInPlayerAt: number;
  /**
   * Timestamp of the most recent gesture that PERSISTENTLY selects a playback
   * speed (Shift+1 / Shift+2). Hold-to-fast-forward is excluded — see
   * `isRateControlGesture`. Tracked separately from
   * `lastUserGestureInPlayerAt` on purpose: that one authorizes playback on
   * "load paused" pages, so speed keys must not feed it.
   *
   * This is the only positive evidence that something other than our own rate
   * catch-up moved `playbackRate`; see `isRateControlGesture`.
   * {@link GESTURE_NEVER_AT} means never.
   */
  lastRateControlGestureAt: number;
  lastExplicitPlaybackAction: ExplicitPlaybackAction | null;
  explicitNonSharedPlaybackUrl: string | null;
  suppressedLocalEndPauseUrl: string | null;
  suppressedLocalEndPauseUntil: number;
  /**
   * Normalized URL of a non-shared page that a non-sharer's player autoplayed
   * into via in-SPA navigation (set by the navigation controller's non-sharer
   * autoplay branch). The playback binding only force-pauses a gesture-less
   * play on a non-shared page when it matches this URL, so a manually opened
   * non-shared video reached by full-page navigation (no prior in-SPA event,
   * hence no marker) is left playable for the user.
   */
  nonSharerAutoplayHoldUrl: string | null;
  /**
   * Normalized URL the local sharer auto-shared as the next video but whose
   * authoritative `room:state` has not arrived yet (`activeSharedUrl` still lags
   * behind it). Lets chained autoplay (A→B→C) keep scheduling: when the player
   * advances B→C before B's `room:state` returns, `activeSharedUrl` is still A,
   * so the navigation guard would otherwise treat B→C as a local detour and not
   * auto-share C. Treating a navigation whose previous page equals this in-flight
   * target as a sharer autoplay re-arms the chain. Cleared once `room:state`
   * confirms it (or another member takes over the share) and on room teardown.
   */
  pendingAutoShareTargetUrl: string | null;
  /**
   * The resolved `/video/...` identity of the room's current shared video when
   * that share is an address-bar-opaque *route* (a festival page shared by its
   * bare `/festival/<id>` url because the page bridge failed to resolve a
   * `bvid`/`cid`). In that state `activeSharedUrl` is itself unstable, so a
   * same-page autoplay to the next video could not be classified or auto-shared.
   * The navigation controller records the resolved identity here when it first
   * discovers the bare-route share's concrete video, then uses it as the stable
   * "from" anchor for the subsequent autoplay. Cleared when the shared url changes
   * (the room confirmed a concrete next video), on leaving the page, and on room
   * teardown.
   */
  resolvedSharedVideoUrl: string | null;
  lastForcedPauseAt: number;
  pauseHoldUntil: number;
  pendingPlaybackApplication: PlaybackState | null;
  pendingPlaybackDrift: PendingPlaybackDrift | null;
  programmaticApplyUntil: number;
  /**
   * When the current programmatic-apply window opened. Applying a remote state
   * fires the same DOM events a user would, so distinguishing our own echo from
   * a real interaction needs the window's *start*: only a gesture made after it
   * can belong to the user.
   */
  programmaticApplyAt: number;
  /**
   * Which local events the open window is allowed to explain.
   *
   * `"all"` is a real apply of a remote state: it writes currentTime and/or
   * play/pause, so every transport event that follows may be its echo.
   * `"ratechange"` is the soft-apply cancel restoring its snapshot playback
   * rate — the only DOM event that write can produce. Scoping it matters
   * because that cancel is usually triggered BY the user (their `seeking` /
   * `pause` handler calls it): a window that also claimed their seek would
   * discard the very interaction that opened it.
   */
  programmaticApplyScope: ProgrammaticApplyScope;
  programmaticApplySignature: ProgrammaticPlaybackSignature | null;
  softApplyCooldownUntil: number;
  softApplyCooldownUrl: string | null;
  remoteFollowPlayingUntil: number;
  remoteFollowPlayingUrl: string | null;
  suppressedRemotePlayback: SuppressedRemotePlayback | null;
  recentRemotePlayingIntent: RecentRemotePlayingIntent | null;
  lastExplicitUserAction: ExplicitUserAction | null;
  /**
   * What this side was doing when the in-flight explicit seek STARTED, or null
   * when no seek is in flight. Read together with `lastExplicitUserAction`,
   * which bounds its lifetime.
   *
   * `getBroadcastPlayState` needs the origin, not the current state, and needs
   * all three values:
   *
   * - `playing` / `buffering` origin — the seek moves the room, so the events
   *   that make it up must broadcast as `playing` even mid-stall, otherwise
   *   receivers ahead of the frozen target skip the jump entirely (#198).
   * - `paused` origin — scrubbing a paused video must stay `paused`. Forcing it
   *   would broadcast `playing` and start playback for the whole room.
   * - `buffering` origin additionally suppresses the `pause`/`waiting`/`stalled`
   *   events that FOLLOW the seek. Those never carry `explicit-seek` and their
   *   `currentTime` is frozen at the target without playing from it, so forcing
   *   them publishes a frozen position as a healthy one and drags members who
   *   already followed the jump back to it.
   *
   * `intendedPlayState` cannot answer this on its own: `broadcastPlayback`
   * writes it back to whatever was just broadcast, so the first forced `seeking`
   * flips it to `playing` and every later event of the same seek looks like it
   * came from healthy playback. Snapshotted when the seek is first recorded,
   * before that write-back — and deliberately NOT re-snapshotted by the
   * `seeked` that follows the same gesture, which would read the flipped value.
   */
  explicitSeekOriginPlayState: PlaybackState["playState"] | null;
  lastNonSharedGuardUrl: string | null;
  /**
   * Captures `activeSharedUrl` at the moment in-room SPA navigation is
   * detected. Used as a "settle anchor": until the page bridge resolves the
   * new page to a normalized URL different from this anchor (or the room's
   * shared video changes), playback broadcasts are suppressed so that stale
   * page-bridge data captured during the SPA transition (typically from old
   * `__INITIAL_STATE__.epInfo` that has not yet been refreshed) cannot leak
   * out as bogus updates against the previously shared video.
   */
  postNavigationAnchorSharedUrl: string | null;
  postNavigationAnchorSetAt: number;
  /**
   * Set when the local sharer's *own* shared video reaches its natural end.
   * While set, playback broadcasts for this (still the room's) shared URL are
   * suppressed so the autoplay-next handoff does not relay a misleading
   * "paused"/"jumped to 0:00" against the old video to every peer: at a natural
   * end the browser emits an end `pause`, and when Bilibili autoplays the next
   * episode into the same element before the page URL refreshes, a `seek` back
   * to 0 while the page bridge still resolves the old URL. The next auto-share
   * lands moments later; suppressing this transition keeps peers from seeing
   * those two spurious notifications before "shared a new video". Cleared when
   * the next share confirms (via [[resetPlaybackSyncState]]), a fresh user
   * gesture replays it, the page moves on, or [[sharerEndedSuppressionUntil]].
   */
  sharerEndedSuppressionUrl: string | null;
  sharerEndedSuppressionUntil: number;
  /**
   * Logical arming timestamp for [[sharerEndedSuppressionUrl]], anchored on the
   * natural-end media event. An async identity read may assign the marker later,
   * but moving this timestamp to the bridge reply would hide a replay gesture
   * made while that read was pending. A gesture releases suppression only when
   * it postdates this; an older gesture (e.g. dragging to the end or pressing
   * play just before it) must not leak the next-episode seek-to-0 as the very
   * "jumped to 0:00" noise this suppression exists to hide.
   */
  sharerEndedSuppressionArmedAt: number;
  /**
   * The shared video URL that most recently reached its natural end on this
   * page, and when. Unlike [[sharerEndedSuppressionUrl]] /
   * [[suppressedLocalEndPauseUrl]] (which the broadcast gate and
   * `resetUserGestureState` clear eagerly, often before the navigation watcher
   * runs), this pair is a durable "the shared video just ended here" signal that
   * only [[resetPlaybackSyncState]] / room teardown clears. The navigation
   * controller reads it to recognise an autoplay-next even when the address-bar
   * URL form differs (bangumi season pages) or a recent seek-to-the-end leaves
   * the gesture window warm — both of which would otherwise misclassify the
   * advance as a manual switch and skip the auto-share / non-sharer hold.
   */
  sharedVideoNaturalEndUrl: string | null;
  sharedVideoNaturalEndAt: number;
  festivalSnapshot: FestivalVideoSnapshot | null;
  /**
   * Timestamp of the most recent `waiting`/`stalled` event from the local
   * video element. Used to distinguish buffer-induced pauses (which should be
   * reported to peers as `buffering`) from user-initiated pauses.
   */
  lastBufferSignalAt: number;
  /**
   * Timestamp when playback listeners were most recently attached to a *new*
   * `<video>` element. Bilibili's player recreates its media element to recover
   * from a buffer stall, and the replacement element starts out paused — no
   * `pause` event ever fires for it, so the pause classifier below has no other
   * way to tell that stall apart from the user pressing pause.
   */
  lastVideoElementBoundAt: number;
  /**
   * Timestamp when the current local pause began. A DOM `pause` event normally
   * records it; an extension-owned pause records it with the `pause()` command
   * so the active pause remains identified even if the player drops that event.
   * Reset to 0 once playback resumes. Together with
   * [[pauseClassifiedAsBuffer]] this powers the "buffer-pause → buffering"
   * remote broadcast classification and its upgrade-to-`paused` timeout.
   */
  pauseStartedAt: number;
  /**
   * Whether the active pause is currently classified as buffer-induced. A pause
   * observer sets it when recent buffer evidence is newer than any extension
   * pause command; that command instead establishes the active record with this
   * flag false. Cleared on resume. The broadcast layer reports `buffering`
   * instead of `paused` while this flag is on and within the upgrade threshold.
   */
  pauseClassifiedAsBuffer: boolean;
  /**
   * When a remote `paused` room state arrives, we briefly hold off applying
   * it to absorb the common "buffer hiccup" pattern where the remote sends
   * `paused` then immediately `playing` within ~1s. While this field is set,
   * a matching `playing` arrival (same URL, |t-delta| < 0.5s) drops the
   * deferred paused entirely.
   */
  deferredRemotePausedState: RoomState | null;
  deferredRemotePausedTimerId: number | null;
}

/**
 * Clear stale user gesture and explicit action state.
 *
 * Call this when the playback context changes (e.g. in-room SPA navigation)
 * so that timestamps from the previous page cannot trick autoplay detection
 * into treating browser-initiated playback as a user action.
 */
export function resetUserGestureState(state: ContentRuntimeState): void {
  invalidatePlaybackContext(state);
  // A navigation ends the page's player session as well as the room's playback
  // context. The pause classification it clears describes the element this page
  // is leaving, so delayed work anchored on it goes with it.
  invalidatePlayerSession(state);
  state.lastUserGestureAt = GESTURE_NEVER_AT;
  state.lastUserGestureInPlayerAt = GESTURE_NEVER_AT;
  state.lastRateControlGestureAt = GESTURE_NEVER_AT;
  state.lastExplicitPlaybackAction = null;
  state.lastExplicitUserAction = null;
  state.explicitSeekOriginPlayState = null;
  state.lastNonSharedGuardUrl = null;
  state.lastForcedPauseAt = 0;
  state.suppressedLocalEndPauseUrl = null;
  state.suppressedLocalEndPauseUntil = 0;
  state.nonSharerAutoplayHoldUrl = null;
}

export function invalidatePlaybackContext(state: ContentRuntimeState): void {
  state.playbackContextGeneration += 1;
  state.pendingLocalIntent = null;
  state.playerPointer = null;
  state.pendingPlaybackDrift = null;
}

/**
 * End the current player session: this page's `<video>` element as seen by this
 * membership of a room. Call it on a real navigation and on every change of
 * `activeRoomCode` (join, leave, switch).
 *
 * It drops the buffer-pause classification with the generation, because those
 * fields are the premise the pending upgrade verifies itself against and they
 * are just as session-bound: `lastBufferSignalAt` only exists to attribute the
 * NEXT pause within `bufferSignalWindowMs` to a stall, so carrying it into a new
 * membership lets that room's first pause borrow the previous room's `waiting`
 * and go out as `buffering`; and a classification carried across would make the
 * new room's `video:share` snapshot say `buffering` with no armed upgrade left
 * to correct it. What must survive is narrower: the same classification across
 * our OWN share confirming, which changes no room code and is not a session
 * boundary (#258).
 */
export function invalidatePlayerSession(state: ContentRuntimeState): void {
  state.playerSessionGeneration += 1;
  state.playerPointer = null;
  state.lastBufferSignalAt = 0;
  state.pauseStartedAt = 0;
  state.pauseClassifiedAsBuffer = false;
}

// A returning member already received a baseline on this page. Playback
// delivery is closed until the new connection restores it.
export function isRestoringPlayback(state: ContentRuntimeState): boolean {
  return (
    state.pendingRoomStateHydration &&
    state.hasReceivedInitialRoomState &&
    !state.hydrationReady
  );
}

/** Update the membership identity and end element-local work on every change. */
export function setRoomMembership(
  state: ContentRuntimeState,
  roomCode: string | null,
  memberId: string | null,
  resetPlaybackDelivery: () => void,
): void {
  const roomChanged = state.activeRoomCode !== roomCode;
  // A same-room reconnect can restore the exact same member and snapshot.
  // Retire the previous delivery history on loss, before either can return.
  if (
    !roomChanged &&
    roomCode &&
    state.localMemberId &&
    state.localMemberId !== memberId
  ) {
    resetPlaybackDelivery();
    state.hydrationReady = false;
    state.pendingRoomStateHydration = true;
  }
  if (roomChanged || state.localMemberId !== memberId) {
    state.pendingPlaybackDrift = null;
  }
  state.activeRoomCode = roomCode;
  state.localMemberId = memberId;
  if (roomChanged) {
    invalidatePlayerSession(state);
  }
}

export function createContentRuntimeState(): ContentRuntimeState {
  return {
    localMemberId: null,
    rttMs: null,
    lastLocalPlaybackVersion: null,
    pendingLocalPlaybackOverride: null,
    activeSharedUrl: null,
    activeSharedByMemberId: null,
    activeRoomCode: null,
    hydrationReady: false,
    hasReceivedInitialRoomState: false,
    pendingRoomStateHydration: true,
    playbackContextGeneration: 0,
    playerSessionGeneration: 0,
    playerPointer: null,
    intendedPlayState: "paused",
    intendedPlaybackRate: 1,
    pendingLocalIntent: null,
    lastLocalIntentAt: 0,
    lastLocalIntentPlayState: null,
    lastUserGestureAt: GESTURE_NEVER_AT,
    lastUserGestureInPlayerAt: GESTURE_NEVER_AT,
    lastRateControlGestureAt: GESTURE_NEVER_AT,
    lastExplicitPlaybackAction: null,
    explicitNonSharedPlaybackUrl: null,
    suppressedLocalEndPauseUrl: null,
    suppressedLocalEndPauseUntil: 0,
    nonSharerAutoplayHoldUrl: null,
    pendingAutoShareTargetUrl: null,
    resolvedSharedVideoUrl: null,
    lastForcedPauseAt: 0,
    pauseHoldUntil: 0,
    pendingPlaybackApplication: null,
    pendingPlaybackDrift: null,
    programmaticApplyUntil: 0,
    programmaticApplyAt: 0,
    programmaticApplyScope: "all",
    programmaticApplySignature: null,
    softApplyCooldownUntil: 0,
    softApplyCooldownUrl: null,
    remoteFollowPlayingUntil: 0,
    remoteFollowPlayingUrl: null,
    suppressedRemotePlayback: null,
    recentRemotePlayingIntent: null,
    lastExplicitUserAction: null,
    explicitSeekOriginPlayState: null,
    lastNonSharedGuardUrl: null,
    postNavigationAnchorSharedUrl: null,
    postNavigationAnchorSetAt: 0,
    sharerEndedSuppressionUrl: null,
    sharerEndedSuppressionUntil: 0,
    sharerEndedSuppressionArmedAt: 0,
    sharedVideoNaturalEndUrl: null,
    sharedVideoNaturalEndAt: 0,
    festivalSnapshot: null,
    lastBufferSignalAt: 0,
    lastVideoElementBoundAt: 0,
    pauseStartedAt: 0,
    pauseClassifiedAsBuffer: false,
    deferredRemotePausedState: null,
    deferredRemotePausedTimerId: null,
  };
}
