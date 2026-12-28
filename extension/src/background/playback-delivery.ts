import type { PlaybackState, RoomState } from "@bili-syncplay/protocol";
import { playbackIntervals } from "./clock-sync";

// A following tick can supersede a seek while persistence, navigation or
// tabs.query waits. The command belongs to the pending delivery, not the cache.
export interface PendingSeek {
  origin: PlaybackState;
  revision?: number;
}

export function nextPendingSeek(
  previous: { cache: RoomState; pendingSeek?: PendingSeek } | undefined,
  next: RoomState,
  memberId: string,
  revision?: number,
): PendingSeek | undefined {
  const frame = next.playback;
  if (
    !next.sharedVideo ||
    frame?.playState !== "playing" ||
    frame.actorId === memberId ||
    frame.naturalEnd ||
    frame.userInitiated
  )
    return;

  const last = previous?.cache.playback;
  const replay =
    last &&
    frame.actorId === last.actorId &&
    frame.seq === last.seq &&
    frame.serverTime === last.serverTime;
  if (!replay && frame.syncIntent === "explicit-seek")
    return { origin: frame, revision };

  const pending = previous?.pendingSeek;
  if (
    !pending ||
    !last ||
    frame.actorId !== last.actorId ||
    frame.url !== last.url ||
    frame.playbackRate !== last.playbackRate ||
    next.sharedVideo.url !== previous.cache.sharedVideo?.url ||
    next.sharedVideo.sharedByMemberId !==
      previous.cache.sharedVideo.sharedByMemberId
  )
    return;

  // Roster changes and full reads can rewrap a frame, but never re-arm it.
  if (replay)
    return frame.currentTime === last.currentTime &&
      frame.syncIntent === last.syncIntent &&
      revision === pending.revision
      ? pending
      : undefined;

  // A gap can hide another command. Compare against the original target so
  // a burst cannot accumulate small offsets into a different timeline.
  if (
    !frame.syncIntent &&
    frame.seq > last.seq &&
    frame.currentTime >= last.currentTime &&
    frame.serverTime >= last.serverTime &&
    (pending.revision === undefined
      ? revision === undefined
      : revision === pending.revision + 1) &&
    playbackIntervals(pending.origin, frame).continuous
  )
    return { origin: pending.origin, revision };
}
