import {
  isExplicitControlSyncIntent,
  normalizeBilibiliUrl,
  type PlaybackState,
} from "@bili-syncplay/protocol";
import type { PersistedRoom, PlaybackAuthority } from "./types.js";

type PlaybackTransition = {
  authorityKind: Exclude<PlaybackAuthority["kind"], "share"> | null;
};

export type PlaybackUpdateDecision =
  | {
      kind: "ignore";
      reason: "authority-window-follow" | "timeline-regression";
    }
  | { kind: "progress"; transition: null }
  | { kind: "control" | "observation"; transition: PlaybackTransition | null };

// The caller stamps actorId and serverTime again on every CAS attempt.
// Only explicit seek/ratechange bypass follow arbitration. A user pause
// gets the same conflict protection but is still subject to that window.
export function decidePlaybackUpdate(args: {
  currentPlayback: PlaybackState | null;
  incomingPlayback: PlaybackState;
  authority: PlaybackAuthority | null;
}): PlaybackUpdateDecision {
  const { currentPlayback: current, incomingPlayback: next, authority } = args;
  const explicit = isExplicitControlSyncIntent(next.syncIntent);
  if (current && current.actorId !== next.actorId && !explicit) {
    if (isAuthorityFollow(current, next, authority)) {
      return { kind: "ignore", reason: "authority-window-follow" };
    }
    if (
      next.playState === "playing" &&
      next.currentTime + 0.6 < current.currentTime
    ) {
      return { kind: "ignore", reason: "timeline-regression" };
    }
  }

  const kind =
    explicit ||
    (next.playState === "paused" &&
      next.userInitiated === true &&
      !next.naturalEnd)
      ? "control"
      : "observation";
  if (current && isSteadyPlaybackTick(current, next)) {
    // No steady tick refreshes the veto or earns an audit entry, including
    // repeated pauses, which could otherwise keep vetoing autoplay-next.
    // Only ordinary, non-regressing playback yields to a racing control.
    if (
      next.playState === "playing" &&
      !next.userInitiated &&
      !next.naturalEnd &&
      current.playbackRate === next.playbackRate &&
      next.currentTime >= current.currentTime
    ) {
      return { kind: "progress", transition: null };
    }
    return { kind, transition: null };
  }

  return {
    kind,
    transition: { authorityKind: derivePlaybackAuthorityKind(current, next) },
  };
}

function isAuthorityFollow(
  current: PlaybackState,
  next: PlaybackState,
  authority: PlaybackAuthority | null,
): boolean {
  if (
    !authority ||
    next.serverTime >= authority.until ||
    authority.actorId === next.actorId
  ) {
    return false;
  }
  const close = Math.abs(next.currentTime - current.currentTime) < 1.2;
  const preservePlaying = authority.kind !== "pause";
  if (next.playState === "playing") {
    return (
      current.playState !== "playing" ||
      close ||
      (preservePlaying && current.actorId === authority.actorId)
    );
  }
  return (
    preservePlaying &&
    current.playState === "playing" &&
    close &&
    next.currentTime <= current.currentTime + 0.15
  );
}

// Actor handovers are normal between timeupdates. Use only server stamps:
// a client can forge the elapsed time in updatedAt.
function isSteadyPlaybackTick(
  previous: PlaybackState,
  next: PlaybackState,
): boolean {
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

function derivePlaybackAuthorityKind(
  current: PlaybackState | null,
  next: PlaybackState,
): PlaybackTransition["authorityKind"] {
  if (!current) return "play";
  if (next.playState !== "playing") return "pause";
  if (Math.abs(next.playbackRate - current.playbackRate) > 0.01) {
    return "ratechange";
  }
  if (
    next.syncIntent === "explicit-seek" ||
    Math.abs(next.currentTime - current.currentTime) >= 2.5
  ) {
    return "seek";
  }
  return current.playState !== "playing" ? "play" : null;
}

// A gap can hide a newer control followed by a tick. Only a progress write
// stamps its own version. A re-share can look like a tick, even on the same URL.
export function isCompetingProgress(args: {
  current: PersistedRoom;
  latest: PersistedRoom;
  actorId: string;
  sharedUrl: string;
}): boolean {
  const { current, latest, actorId, sharedUrl } = args;
  return (
    latest.joinToken === current.joinToken &&
    latest.version === current.version + 1 &&
    latest.progressVersion === latest.version &&
    latest.playback !== null &&
    latest.playback.actorId !== actorId &&
    latest.sharedVideo !== null &&
    normalizeBilibiliUrl(latest.sharedVideo.url) === sharedUrl
  );
}
