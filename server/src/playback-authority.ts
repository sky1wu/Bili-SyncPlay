import {
  isExplicitControlSyncIntent,
  type PlaybackState,
} from "@bili-syncplay/protocol";
import type { PlaybackAuthority } from "./types.js";

export type PlaybackAcceptanceDecision =
  | { decision: "accept"; reason: "same-actor" | "no-current" | "default" }
  | {
      decision: "ignore-as-follow";
      reason: "authority-window-follow";
    }
  | {
      decision: "ignore-stale-like";
      reason: "timeline-regression";
    };

export function decidePlaybackAcceptance(args: {
  currentPlayback: PlaybackState | null;
  authority: PlaybackAuthority | null;
  incomingPlayback: PlaybackState;
  currentTime: number;
}): PlaybackAcceptanceDecision {
  if (!args.currentPlayback) {
    return { decision: "accept", reason: "no-current" };
  }

  if (args.currentPlayback.actorId === args.incomingPlayback.actorId) {
    return { decision: "accept", reason: "same-actor" };
  }

  const currentIsStopLike =
    args.currentPlayback.playState === "paused" ||
    args.currentPlayback.playState === "buffering";
  const incomingIsPlaying = args.incomingPlayback.playState === "playing";
  const incomingIsStopLike =
    args.incomingPlayback.playState === "paused" ||
    args.incomingPlayback.playState === "buffering";
  const incomingIsExplicitControl = isExplicitControlSyncIntent(
    args.incomingPlayback.syncIntent,
  );
  const authority = args.authority;
  const withinAuthorityWindow =
    authority !== null && args.currentTime < authority.until;
  const authorityPrefersPlaybackContinuity =
    authority?.kind === "play" ||
    authority?.kind === "seek" ||
    authority?.kind === "ratechange" ||
    authority?.kind === "share";
  const authorityOwnsCurrentPlayback =
    authority !== null &&
    args.currentPlayback.actorId === authority.actorId &&
    args.currentPlayback.playState === "playing";
  const closeInTimeline =
    Math.abs(
      args.incomingPlayback.currentTime - args.currentPlayback.currentTime,
    ) < 1.2;
  const nonAdvancingStopLike =
    args.incomingPlayback.currentTime <=
    args.currentPlayback.currentTime + 0.15;
  const driftsBackBehindCurrent =
    args.incomingPlayback.currentTime + 0.6 < args.currentPlayback.currentTime;

  if (
    !incomingIsExplicitControl &&
    withinAuthorityWindow &&
    authority.actorId !== args.incomingPlayback.actorId &&
    incomingIsPlaying &&
    (currentIsStopLike ||
      closeInTimeline ||
      (authorityPrefersPlaybackContinuity && authorityOwnsCurrentPlayback))
  ) {
    return {
      decision: "ignore-as-follow",
      reason: "authority-window-follow",
    };
  }

  if (
    !incomingIsExplicitControl &&
    withinAuthorityWindow &&
    authority.actorId !== args.incomingPlayback.actorId &&
    authorityPrefersPlaybackContinuity &&
    incomingIsStopLike &&
    !currentIsStopLike &&
    closeInTimeline &&
    nonAdvancingStopLike
  ) {
    return {
      decision: "ignore-as-follow",
      reason: "authority-window-follow",
    };
  }

  if (
    !incomingIsExplicitControl &&
    incomingIsPlaying &&
    driftsBackBehindCurrent
  ) {
    return {
      decision: "ignore-stale-like",
      reason: "timeline-regression",
    };
  }

  return { decision: "accept", reason: "default" };
}

// Actor handovers are normal between timeupdates. Use server stamps so a
// client cannot disguise a seek by forging the elapsed time in updatedAt.
export function isSteadyPlaybackTick(
  previous: PlaybackState | null,
  next: PlaybackState,
): boolean {
  if (!previous) return false;
  const elapsedSeconds = (next.serverTime - previous.serverTime) / 1000;
  const expectedDelta =
    previous.playState === "playing"
      ? previous.playbackRate * elapsedSeconds
      : 0;
  return (
    previous.playState === next.playState &&
    Math.abs(previous.playbackRate - next.playbackRate) < 0.01 &&
    !next.syncIntent &&
    Math.abs(next.currentTime - previous.currentTime - expectedDelta) < 1
  );
}
