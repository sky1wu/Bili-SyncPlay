import type {
  ClientMessage,
  PlaybackState,
  RoomState,
} from "@bili-syncplay/protocol";
import {
  extrapolatePlayingRoomState,
  resolveContinuousPlaybackAnchorAtMs,
  CLOCK_SYNC_INTERVAL_MS,
  updateClockSample,
} from "./clock-sync";
import type { ClockState, ConnectionState } from "./runtime-state";

export interface ClockController {
  syncClock(): void;
  startClockSyncTimer(): void;
  stopClockSyncTimer(): void;
  updateClockOffset(
    clientSendTime: number,
    serverReceiveTime: number,
    serverSendTime: number,
  ): void;
  compensateRoomState(state: RoomState, anchorAtMs?: number): RoomState;
  /**
   * Record when a playback snapshot was current, in local monotonic time, before
   * anything else can observe it.
   *
   * Anchoring at ingress rather than at the first `compensateRoomState` call takes
   * the question of which caller has to supply an anchor out of the picture:
   * a snapshot becomes readable (`content:get-room-state`) and gets rewrapped
   * (member joins/leaves) while its own handler is still persisting state or
   * opening a tab, and any of those paths compensating first would otherwise anchor
   * it at their own, later moment — losing everything the room played in between.
   */
  markPlaybackArrival(
    playback: PlaybackState | null | undefined,
    atMs: number,
    roomCode: string,
    relayAnchorMs?: number,
  ): void;
}

/**
 * Identity of a playback snapshot. Two broadcasts of the same snapshot share it;
 * two different snapshots must not.
 *
 * `serverTime` is in here as the server's version tag for the snapshot — compared
 * only for equality, never subtracted from a local timestamp, which is the thing
 * this module exists to avoid. Without it the identity is forgeable: `seq` is a
 * per-content-script counter that restarts at 0 on every page load (see
 * `content/index.ts`), so a member who reloads the page and resumes at a position
 * an early-`seq` snapshot already reported would produce a key that has been seen
 * before, and the anchor from that older snapshot would still be standing — adding
 * everything that happened in between to the playback position.
 */
function playbackSnapshotKey(playback: PlaybackState): string {
  return [
    playback.actorId,
    playback.seq,
    playback.serverTime,
    playback.playState,
    playback.url,
    playback.currentTime,
    playback.playbackRate,
  ].join("|");
}

export function createClockController(args: {
  connectionState: ConnectionState;
  clockState: ClockState;
  sendToServer: (message: ClientMessage) => void;
  log: (scope: "background", message: string) => void;
  /**
   * Monotonic time source for anchoring snapshots. Must not be the wall clock:
   * the whole point of the anchor is to be immune to clock adjustments, and
   * `Date.now()` moves when the clock is stepped.
   */
  getMonotonicNow?: () => number;
}): ClockController {
  const monotonicNow = () => args.getMonotonicNow?.() ?? performance.now();
  let playbackAnchor: {
    key: string;
    atMs: number;
    roomCode: string;
    socketGeneration: number;
    source: {
      playback: PlaybackState;
      observedMs: number;
      relayAnchorMs?: number;
    } | null;
  } | null = null;
  function syncClock(): void {
    if (!args.connectionState.connected) {
      return;
    }
    args.sendToServer({
      type: "sync:ping",
      payload: {
        clientSendTime: Date.now(),
      },
    });
  }

  function startClockSyncTimer(): void {
    stopClockSyncTimer();
    args.clockState.clockSyncTimer = self.setInterval(() => {
      syncClock();
    }, CLOCK_SYNC_INTERVAL_MS);
  }

  function stopClockSyncTimer(): void {
    if (args.clockState.clockSyncTimer !== null) {
      clearInterval(args.clockState.clockSyncTimer);
      args.clockState.clockSyncTimer = null;
    }
  }

  function updateClockOffset(
    clientSendTime: number,
    serverReceiveTime: number,
    serverSendTime: number,
  ): void {
    const result = updateClockSample({
      clientSendTime,
      serverReceiveTime,
      serverSendTime,
      now: Date.now(),
      previousRttMs: args.clockState.rttMs,
      previousClockOffsetMs: args.clockState.clockOffsetMs,
      previousSamples: args.clockState.clockSamples,
    });
    args.clockState.rttMs = result.rttMs;
    args.clockState.clockOffsetMs = result.clockOffsetMs;
    args.clockState.clockSamples = result.samples;
    // The raw sample is logged alongside the published estimate: a sample that
    // swings while `rtt` stays flat is the signature of a late-written
    // timestamp, and `out`/`in` say which direction it came from.
    args.log(
      "background",
      `Clock sync offset=${args.clockState.clockOffsetMs}ms rtt=${args.clockState.rttMs}ms ` +
        `sample=${Math.round(result.sample.offsetMs)}ms sampleRtt=${result.sample.rttMs}ms ` +
        `out=${result.sample.outboundMs}ms in=${result.sample.inboundMs}ms window=${result.samples.length}`,
    );
  }

  function rememberAnchor(
    playback: PlaybackState | null | undefined,
    atMs: number,
    roomCode: string,
    ingress: boolean,
    relayAnchorMs?: number,
  ): void {
    if (!playback || playback.playState !== "playing") {
      // An anchor only ever describes the snapshot the room is currently playing
      // out. Dropping it keeps a stale one from outliving a pause, so no future
      // snapshot can be extrapolated across the paused interval.
      playbackAnchor = null;
      return;
    }

    const key = playbackSnapshotKey(playback);
    const { socketGeneration } = args.connectionState;
    const previous =
      playbackAnchor?.roomCode === roomCode ? playbackAnchor : null;
    // Cached snapshots still age during a reconnect. Only the evidence used
    // to compare two deliveries is scoped to a socket.
    const sameSocket = previous?.socketGeneration === socketGeneration;
    if (previous?.key === key) {
      // Replays and member deltas can only improve an anchor with earlier evidence.
      previous.atMs = Math.min(previous.atMs, atMs);
      if (
        ingress &&
        sameSocket &&
        atMs <= (previous.source?.observedMs ?? previous.atMs)
      ) {
        previous.source = { playback, observedMs: atMs, relayAnchorMs };
      }
      return;
    }
    // Only socket arrivals are evidence of downlink delay. A hydration read
    // after a worker restart has no arrival stamp, even if it has serverTime.
    const resolved =
      ingress && sameSocket && previous?.source
        ? resolveContinuousPlaybackAnchorAtMs(
            { ...previous.source, anchorMs: previous.atMs },
            playback,
            atMs,
            relayAnchorMs,
          )
        : atMs;
    playbackAnchor = {
      key,
      atMs: resolved,
      roomCode,
      socketGeneration,
      source: ingress ? { playback, observedMs: atMs, relayAnchorMs } : null,
    };
  }

  function compensateRoomState(
    state: RoomState,
    anchorAtMs?: number,
  ): RoomState {
    if (!state.playback || state.playback.playState !== "playing") {
      playbackAnchor = null;
      return state;
    }

    const now = monotonicNow();
    // Anchors the snapshot if ingress did not already (a replay of a snapshot from
    // a previous service-worker session has no anchor), and corrects one that a
    // reader established late.
    rememberAnchor(state.playback, anchorAtMs ?? now, state.roomCode, false);
    return extrapolatePlayingRoomState(state, now - playbackAnchor!.atMs);
  }

  return {
    markPlaybackArrival: (playback, atMs, roomCode, relayAnchorMs) =>
      rememberAnchor(playback, atMs, roomCode, true, relayAnchorMs),
    syncClock,
    startClockSyncTimer,
    stopClockSyncTimer,
    updateClockOffset,
    compensateRoomState,
  };
}
