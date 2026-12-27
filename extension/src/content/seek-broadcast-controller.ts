import type { PlaybackState, SharedVideo } from "@bili-syncplay/protocol";
import type { PlaybackDraft } from "./playback-broadcast";
import type {
  ContentRuntimeState,
  LocalPlaybackEventSource,
} from "./runtime-state";

const SEEK_QUIET_MS = 100;
const SEEK_RETRY_MS = 500;
export type SeekDelivery = "flush" | "retry";

interface PendingSeek {
  video: HTMLVideoElement;
  payload: PlaybackDraft;
  mode: SeekDelivery | "sample";
  timer: number | null;
  isCurrent: () => boolean;
  releaseDraft?: () => void;
}

// One pending position per player. A press determines when to flush, never
// whether a position is authorized to carry explicit-seek on the wire.
export function createSeekBroadcastController(args: {
  state: ContentRuntimeState;
  nextSeq: () => Promise<number | null>;
  getVideoElement: () => HTMLVideoElement | null;
  getCurrentPlaybackVideo: () => Promise<SharedVideo | null>;
  normalizeUrl: (url: string | undefined | null) => string | null;
  send: (
    video: HTMLVideoElement,
    current: SharedVideo,
    mode: PendingSeek["mode"],
    seq: number,
  ) => Promise<void>;
}) {
  const { state } = args;
  let pending: PendingSeek | null = null;

  function cancel(only?: PlaybackDraft) {
    if (!pending || (only && pending.payload !== only)) return;
    if (pending.timer !== null) window.clearTimeout(pending.timer);
    pending.releaseDraft?.();
    pending = null;
  }

  async function deliver(entry: PendingSeek) {
    if (entry !== pending) return;
    const current = entry.isCurrent()
      ? await args.getCurrentPlaybackVideo().catch(() => null)
      : null;
    // Keep the entry cancellable by an echo while reserving its next send.
    const seq = current && entry === pending ? await args.nextSeq() : null;
    if (entry !== pending) return;
    pending = null;
    try {
      if (
        seq !== null &&
        current &&
        entry.isCurrent() &&
        args.normalizeUrl(current.url) === args.normalizeUrl(entry.payload.url)
      ) {
        // Re-run the ordinary guards using the live playhead and the same action.
        await args.send(entry.video, current, entry.mode, seq);
      }
    } finally {
      entry.releaseDraft?.();
    }
  }

  function arm(entry: PendingSeek) {
    entry.timer = window.setTimeout(
      () => void deliver(entry),
      entry.mode === "retry" ? SEEK_RETRY_MS : SEEK_QUIET_MS,
    );
  }

  function setPlayerPointer(press: ContentRuntimeState["playerPointer"]) {
    state.playerPointer = press;
    // A quiet interval between two steps of a held slider is not a release.
    if (!press && pending?.timer === null) arm(pending);
  }

  function isIntermediate(
    video: HTMLVideoElement,
    source: LocalPlaybackEventSource,
    playState: PlaybackState["playState"],
    rate: number,
  ) {
    // Heartbeats and stall signals can repeat a position while the slider
    // is held. A change in playback state is a new observation and must
    // supersede the pending seek immediately, even before pointer release.
    if (source !== "timeupdate" && source !== "waiting" && source !== "stalled")
      return false;
    return (
      pending?.video === video &&
      pending.payload.playState === playState &&
      pending.payload.playbackRate === rate &&
      pending.isCurrent() &&
      (source === "timeupdate" ||
        pending.payload.currentTime === video.currentTime)
    );
  }

  function defer(
    video: HTMLVideoElement,
    payload: PlaybackDraft,
    source: LocalPlaybackEventSource,
    releaseDraft: () => void,
    delivery?: SeekDelivery,
  ) {
    const previous = pending;
    cancel();
    const { playState } = payload;
    if (delivery === "retry" || !state.activeRoomCode || !state.localMemberId)
      return false;

    const samePlayer = previous?.video === video;
    const held = state.playerPointer?.video === video;
    const explicit =
      payload.syncIntent === "explicit-seek" &&
      (playState === "paused" ||
        (playState === "playing" &&
          !video.paused &&
          state.explicitSeekOriginPlayState === "playing"));

    // A player can schedule the media write for another frame. A moving
    // pointer plus seeking is enough to batch the burst, but not enough to
    // assert user intent. Sample the live state once on release in that case.
    const sample =
      held &&
      state.playerPointer.moved &&
      (source === "seeking" ||
        source === "seeked" ||
        (samePlayer && (source === "canplay" || source === "playing")));
    if (!explicit && !sample) return false;

    // Only explicit targets get a leading update and a bounded retry.
    const trailing =
      samePlayer && (held || previous.payload.playState === playState);
    const mode = !explicit ? "sample" : trailing ? "flush" : "retry";
    const { lastForcedPauseAt, programmaticApplyAt } = state;
    const {
      playbackContextGeneration,
      playerSessionGeneration,
      activeRoomCode,
      activeSharedUrl,
      lastExplicitUserAction,
    } = state;
    pending = {
      video,
      payload,
      mode,
      // A trailing observation has no send of its own. Either we abandon it
      // or a fresh sample takes its place. A leading send owns its own reply.
      releaseDraft: mode === "retry" ? undefined : releaseDraft,
      timer: null,
      isCurrent: () =>
        state.playbackContextGeneration === playbackContextGeneration &&
        state.playerSessionGeneration === playerSessionGeneration &&
        state.activeRoomCode === activeRoomCode &&
        state.activeSharedUrl === activeSharedUrl &&
        state.localMemberId === payload.actorId &&
        state.lastExplicitUserAction === lastExplicitUserAction &&
        state.lastForcedPauseAt === lastForcedPauseAt &&
        state.programmaticApplyAt === programmaticApplyAt &&
        (!explicit ||
          (lastExplicitUserAction?.kind === "seek" &&
            lastExplicitUserAction.at > lastForcedPauseAt &&
            lastExplicitUserAction.at >= programmaticApplyAt)) &&
        args.getVideoElement() === video &&
        (playState === "paused"
          ? video.paused && video.currentTime === payload.currentTime
          : !video.paused) &&
        video.playbackRate === payload.playbackRate,
    };
    if (!held) arm(pending);
    return mode !== "retry";
  }

  return {
    setPlayerPointer,
    isIntermediate,
    defer,
    cancel,
    confirm(seq: number) {
      if (pending && pending.payload.seq !== null && seq >= pending.payload.seq)
        cancel();
    },
    reset() {
      cancel();
      state.playerPointer = null;
    },
  };
}
