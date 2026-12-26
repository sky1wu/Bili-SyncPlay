import type { PlaybackState } from "@bili-syncplay/protocol";
import { getAdaptivePlayingThresholds } from "./playback-reconcile";
import type { ContentRuntimeState } from "./runtime-state";

// Ordinary timeupdates are about 2s apart. A queued burst is one observation.
const MIN_SAMPLE_GAP_MS = 1_000;
const MAX_SAMPLE_GAP_MS = 5_000;
const MAX_TIMELINE_ERROR_SECONDS = 0.35;
// A backlog can deliver several stale heartbeats at their normal cadence.
// For a multi-second rewind, require evidence spanning more than two
// heartbeat intervals, including scheduling slack.
const LARGE_LEAD_SECONDS = 2.5;
const LARGE_LEAD_CONFIRMATION_MS = 5_000;

export interface PendingPlaybackDrift {
  actorId: string;
  receivedAt: number;
  targetTime: number;
  playbackRate: number;
  lead: number;
  repeated: boolean;
  largeLeadSince?: number;
}

/**
 * Called only for fresh versions of the current share. A non-null result
 * replaces the candidate and defers this correction. Never replay a candidate:
 * only a new room snapshot can move the player.
 */
export function pendingDriftAfterSample(args: {
  state: ContentRuntimeState;
  video: HTMLVideoElement;
  playback: PlaybackState;
  now: number;
  correctionBaseRate: number | null;
  targetShifted: boolean;
}): PendingPlaybackDrift | null {
  const { state, video, playback, now, correctionBaseRate } = args;
  if (
    state.pendingRoomStateHydration ||
    !state.hasReceivedInitialRoomState ||
    state.pendingPlaybackApplication ||
    state.intendedPlayState !== "playing" ||
    playback.playState !== "playing" ||
    playback.syncIntent ||
    video.paused ||
    video.seeking ||
    video.ended ||
    video.readyState < 3 ||
    Math.abs(state.intendedPlaybackRate - playback.playbackRate) > 0.01 ||
    Math.abs(
      (correctionBaseRate ?? video.playbackRate) - playback.playbackRate,
    ) > 0.01 ||
    // A running correction already has evidence. Only question a new target
    // that would tear it down, never its regular convergence samples.
    (correctionBaseRate !== null && !args.targetShifted)
  ) {
    return null;
  }

  const lead = video.currentTime - playback.currentTime;
  const { ignoreThreshold } = getAdaptivePlayingThresholds(
    playback.playbackRate,
    false,
  );
  if (lead <= ignoreThreshold) {
    return null;
  }

  const previous = state.pendingPlaybackDrift;
  const largeLead = lead / playback.playbackRate > LARGE_LEAD_SECONDS;
  const sample = {
    actorId: playback.actorId,
    receivedAt: now,
    targetTime: playback.currentTime,
    playbackRate: playback.playbackRate,
    lead,
    repeated: false,
    largeLeadSince: largeLead ? now : undefined,
  };
  if (
    !previous ||
    previous.playbackRate !== playback.playbackRate ||
    now - previous.receivedAt > MAX_SAMPLE_GAP_MS
  ) {
    return sample;
  }

  const elapsed = now - previous.receivedAt;
  if (elapsed < MIN_SAMPLE_GAP_MS) return previous;
  // Keep the start of this run even if jitter takes the lead just below
  // the boundary. A recovered playhead clears the entire candidate above.
  sample.largeLeadSince = previous.largeLeadSince ?? sample.largeLeadSince;
  if (
    sample.largeLeadSince !== undefined &&
    now - sample.largeLeadSince < LARGE_LEAD_CONFIRMATION_MS
  ) {
    return sample;
  }
  const expected =
    previous.targetTime + (previous.playbackRate * elapsed) / 1000;
  const consistent =
    Math.abs(playback.currentTime - expected) <= MAX_TIMELINE_ERROR_SECONDS;
  // A handoff alone cannot confirm a lead. A third independent observation
  // on the same timeline can, even when the two senders alternate. Never
  // apply the same-sender jitter fallback across conflicting timelines.
  if (previous.actorId !== playback.actorId) {
    return consistent && previous.repeated
      ? null
      : { ...sample, repeated: consistent };
  }
  if (consistent) {
    return null;
  }

  // Persistent jitter can alternate between two leads forever. On the third
  // independent sample allow the smaller correction, never a growing spike.
  if (previous.repeated && lead <= previous.lead) return null;
  return { ...sample, repeated: true };
}
