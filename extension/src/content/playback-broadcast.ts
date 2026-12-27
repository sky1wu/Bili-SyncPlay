import {
  isPlaybackControl,
  type PlaybackState,
  type SharedVideo,
} from "@bili-syncplay/protocol";
import type { LocalPlaybackEventSource } from "./runtime-state";

// A coalesced target is visible to local guards immediately. It cannot be
// acknowledged by sequence until a real send has reserved its number.
export type PlaybackDraft = Omit<PlaybackState, "seq"> & { seq: number | null };

const EXPLICIT_SEEK_BROADCAST_GRACE_MS = 2_500;

export function shouldPauseForNonSharedBroadcast(args: {
  activeRoomCode: string | null;
  activeSharedUrl: string | null;
  normalizedCurrentVideoUrl: string | null;
  explicitNonSharedPlaybackUrl: string | null;
  playState: PlaybackState["playState"];
  lastExplicitPlaybackAction: {
    playState: "playing" | "paused";
    at: number;
  } | null;
  now: number;
  userGestureGraceMs: number;
}): boolean {
  if (
    !args.activeRoomCode ||
    !args.activeSharedUrl ||
    args.normalizedCurrentVideoUrl === args.activeSharedUrl
  ) {
    return false;
  }

  if (
    args.playState !== "playing" ||
    args.explicitNonSharedPlaybackUrl === args.normalizedCurrentVideoUrl
  ) {
    return false;
  }

  return !(
    args.lastExplicitPlaybackAction &&
    args.lastExplicitPlaybackAction.playState === "playing" &&
    args.now - args.lastExplicitPlaybackAction.at < args.userGestureGraceMs
  );
}

/**
 * `updatedAt` is the one timestamp in this module that leaves the machine: it is
 * the protocol's "sender timestamp (ms)", so it must be a WALL-CLOCK reading
 * (`Date.now()`) even though every other `now` here is a monotonic one. Nothing
 * currently reads it back — the server deliberately measures elapsed time from
 * its own `serverTime` instead (`room-service.ts`) — but it is a documented wire
 * field, and putting a `performance.now()` reading there would silently redefine
 * it for anyone who does.
 */
export function createPlaybackBroadcastPayload(args: {
  currentVideo: SharedVideo;
  currentTime: number;
  playState: PlaybackState["playState"];
  syncIntent?: PlaybackState["syncIntent"];
  userInitiated?: boolean;
  naturalEnd?: boolean;
  playbackRate: number;
  actorId: string;
  updatedAt: number;
}): PlaybackDraft {
  const payload: PlaybackDraft = {
    url: args.currentVideo.url,
    currentTime: args.currentTime,
    playState: args.playState,
    syncIntent: args.syncIntent,
    playbackRate: args.playbackRate,
    updatedAt: args.updatedAt,
    serverTime: 0,
    actorId: args.actorId,
    seq: null,
  };
  // Omit these flags entirely (instead of serializing `false`) when not set, so
  // we stay byte-identical to legacy senders on the wire for non-user pauses.
  if (args.userInitiated) {
    payload.userInitiated = true;
  }
  if (args.naturalEnd) {
    payload.naturalEnd = true;
  }
  return payload;
}

/**
 * Returns `true` when this broadcast represents a true user-driven pause
 * (e.g. the user clicked pause on the player). False/undefined otherwise.
 *
 * The signal is consumed by peers to skip the remote-pause flicker debounce,
 * so it must be conservative: any pause that *could* be buffer-induced,
 * programmatic-apply-induced, or post-forced-pause must NOT be marked.
 */
export function deriveUserInitiatedPause(args: {
  eventSource: LocalPlaybackEventSource;
  playState: PlaybackState["playState"];
  lastExplicitUserAction: {
    kind: "play" | "pause" | "seek" | "ratechange";
    at: number;
  } | null;
  lastForcedPauseAt: number;
  programmaticApplyUntil: number;
  programmaticApplyPlayState: PlaybackState["playState"] | null;
  now: number;
  userGestureGraceMs: number;
}): boolean {
  if (args.eventSource !== "pause" || args.playState !== "paused") {
    return false;
  }
  if (
    !args.lastExplicitUserAction ||
    args.lastExplicitUserAction.kind !== "pause" ||
    args.lastExplicitUserAction.at <= args.lastForcedPauseAt ||
    args.now - args.lastExplicitUserAction.at >= args.userGestureGraceMs
  ) {
    return false;
  }
  // A programmatic remote-paused apply also fires a `pause` DOM event. Even
  // though we usually suppress that broadcast via the programmatic guard,
  // belt-and-braces: never tag the broadcast as user-initiated while a
  // matching paused-apply window is still open.
  if (
    args.programmaticApplyPlayState === "paused" &&
    args.now < args.programmaticApplyUntil
  ) {
    return false;
  }
  return true;
}

export function derivePlaybackSyncIntent(args: {
  eventSource: LocalPlaybackEventSource;
  lastExplicitUserAction: {
    kind: "play" | "pause" | "seek" | "ratechange";
    at: number;
  } | null;
  lastForcedPauseAt: number;
  now: number;
  userGestureGraceMs: number;
}): PlaybackState["syncIntent"] | undefined {
  const hasActiveExplicitUserAction =
    args.lastExplicitUserAction &&
    args.lastExplicitUserAction.at > args.lastForcedPauseAt;

  if (
    args.eventSource === "ratechange" &&
    hasActiveExplicitUserAction &&
    args.lastExplicitUserAction.kind === "ratechange" &&
    args.now - args.lastExplicitUserAction.at < args.userGestureGraceMs
  ) {
    return "explicit-ratechange";
  }

  // `timeupdate` is deliberately absent. It is a periodic heartbeat, not part of
  // the seek: it fires whenever 2s have passed since the last broadcast, which
  // lands it squarely inside EXPLICIT_SEEK_BROADCAST_GRACE_MS after every user
  // seek. An explicit seek bypasses ordinary drift thresholds and cancels
  // in-flight correction. A heartbeat must never reassert the old gesture.
  //
  // The jump itself is never lost: the events below ARE the seek, and a seek
  // large enough to matter still crosses the ordinary `playing-hard-drift`
  // threshold if they were all suppressed.
  if (
    (args.eventSource !== "seeking" &&
      args.eventSource !== "seeked" &&
      args.eventSource !== "play" &&
      args.eventSource !== "playing" &&
      args.eventSource !== "canplay") ||
    !hasActiveExplicitUserAction ||
    args.lastExplicitUserAction.kind !== "seek" ||
    args.now - args.lastExplicitUserAction.at >=
      Math.max(args.userGestureGraceMs, EXPLICIT_SEEK_BROADCAST_GRACE_MS)
  ) {
    return undefined;
  }

  return "explicit-seek";
}

export type PlaybackKind = "progress" | "control" | "observation";
const PROGRESS_INTERVAL_MS = 2_000;

// The DOM listener uses this before any page-bridge read. Explicit controls
// and real state transitions never wait for a periodic sampling deadline.
export function progressSampleDue(paused: boolean, elapsedMs: number): boolean {
  return !paused && elapsedMs > PROGRESS_INTERVAL_MS;
}

// A periodic sample must never claim a user's control. A stall, pause or
// natural end is an observation in its own right, not disposable progress.
export function classifyPlayback(input: {
  eventSource: LocalPlaybackEventSource;
  playState: PlaybackState["playState"];
  syncIntent: PlaybackState["syncIntent"];
  userInitiated: boolean;
  naturalEnd?: boolean;
}): PlaybackKind {
  if (isPlaybackControl(input)) return "control";
  if (
    input.eventSource === "timeupdate" &&
    input.playState === "playing" &&
    !input.userInitiated &&
    !input.naturalEnd
  )
    return "progress";
  return "observation";
}
