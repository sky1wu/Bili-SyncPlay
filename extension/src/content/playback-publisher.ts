import type { PlaybackState } from "@bili-syncplay/protocol";
import type { ContentRuntimeState } from "./runtime-state";
import type { PlaybackPublication } from "./playback-decision";
import { capturePlaybackTarget, currentLocalIntent } from "./playback-session";
import type { SyncOptions } from "./sync-options";
import type { PendingLocalOverrideController } from "./pending-local-override";
import { createSeekBroadcastController } from "./seek-broadcast-controller";
import {
  createPlaybackBroadcastPayload,
  type PlaybackDraft,
  type PlaybackKind,
} from "./playback-broadcast";
import {
  formatPlaybackDiagnostic,
  type createPlaybackDiagnostics,
} from "./playback-diagnostics";

const DUPLICATE_BROADCAST_TIME_EPSILON_SECONDS = 0.05;

export function createPlaybackPublisher(
  args: Pick<
    SyncOptions,
    | "runtimeState"
    | "normalizeUrl"
    | "getVideoElement"
    | "getCurrentPlaybackVideo"
    | "nextSeq"
    | "sendPlaybackUpdate"
    | "shouldLogHeartbeat"
    | "broadcastLogState"
    | "markBroadcastAt"
    | "debugLog"
    | "duplicateBroadcastWindowMs"
  > & {
    monotonicNow: () => number;
    isLiveProgress: (sample: PlaybackPublication, now: number) => boolean;
    pendingLocalOverride: PendingLocalOverrideController;
    refresh: () => void;
    resample: Parameters<typeof createSeekBroadcastController>[0]["send"];
    logHeartbeatMessage: ReturnType<
      typeof createPlaybackDiagnostics
    >["logHeartbeatMessage"];
  },
) {
  const { monotonicNow, pendingLocalOverride } = args;
  const duplicateBroadcastLogState = { key: null as string | null, at: 0 };
  // A worker receipt only confirms forwarding. Deduplication and seek
  // cancellation require an echo from this membership's room.
  let roomConfirmedBroadcast: {
    seq: number;
    normalizedUrl: string | null;
    playState: PlaybackState["playState"];
    syncIntent: PlaybackState["syncIntent"] | undefined;
    userInitiated: boolean;
    naturalEnd: boolean;
    currentTime: number;
    playbackRate: number;
    at: number;
  } | null = null;
  const dispatchPlaybackLogState = { key: null as string | null, at: 0 };

  // A worker can disappear while a port is waiting for an answer.
  const reserveSequence = () => args.nextSeq().catch(() => null);
  let lastDispatch: PlaybackDraft | null = null;
  let lastReservedSeq = -1;
  const seeks = createSeekBroadcastController({
    nextSeq: reserveSequence,
    state: args.runtimeState,
    getVideoElement: args.getVideoElement,
    getCurrentPlaybackVideo: args.getCurrentPlaybackVideo,
    normalizeUrl: args.normalizeUrl,
    send: args.resample,
  });

  // Only periodic samples share a reservation. A newer control takes a
  // fresh number without waiting behind a sample or inheriting its reply.
  let progress: {
    latest: PlaybackPublication;
    current: () => boolean;
  } | null = null;

  function reset() {
    progress = null;
    args.runtimeState.pendingLocalIntent = null;
    seeks.reset();
    pendingLocalOverride.clearPendingLocalPlaybackOverride("reset");
    args.runtimeState.lastLocalPlaybackVersion = null;
    args.runtimeState.lastLocalIntentPlayState = null;
    roomConfirmedBroadcast = null;
    lastDispatch = null;
  }

  function confirm(playback: PlaybackState | null) {
    if (
      playback &&
      args.runtimeState.localMemberId &&
      playback.actorId === args.runtimeState.localMemberId
    ) {
      seeks.confirm(playback.seq);
      roomConfirmedBroadcast = {
        seq: playback.seq,
        normalizedUrl: args.normalizeUrl(playback.url),
        playState: playback.playState,
        syncIntent: playback.syncIntent,
        userInitiated: playback.userInitiated === true,
        naturalEnd: playback.naturalEnd === true,
        currentTime: playback.currentTime,
        playbackRate: playback.playbackRate,
        at: monotonicNow(),
      };
    }
  }

  function begin(
    draft: PlaybackDraft,
    now: number,
    kind: PlaybackKind,
    isCurrent: () => boolean,
  ) {
    // A timeupdate has no local gesture or override to acknowledge. Only
    // an observation or control can own the rejection/recovery handshake.
    if (kind === "progress")
      return { intent: null, override: null, releaseDraft: () => {} };
    const intent: NonNullable<ContentRuntimeState["pendingLocalIntent"]> = {
      isCurrent,
      at: now,
      playState: draft.playState,
      // Coalescing can replace an unacknowledged target, but a snapshot it
      // blocked still needs recovery if the replacement also fails.
      missedRoomState:
        currentLocalIntent(args.runtimeState)?.missedRoomState ?? false,
    };
    args.runtimeState.pendingLocalIntent = intent;
    const override = pendingLocalOverride.rememberPendingLocalPlaybackOverride(
      draft,
      now,
      isCurrent,
    );

    // A newer drag can already own an unnumbered target. Sequence numbers
    // cannot identify it until the worker has replied, but object identity can.
    const releaseDraft = () => {
      if (
        override &&
        args.runtimeState.pendingLocalPlaybackOverride === override
      ) {
        pendingLocalOverride.clearPendingLocalPlaybackOverride("not forwarded");
      }
      if (args.runtimeState.pendingLocalIntent === intent) {
        args.runtimeState.pendingLocalIntent = null;
        // A pause may have been the last frame. Re-read the current room,
        // never replay a position that a newer frame can supersede.
        if (intent.missedRoomState) args.refresh();
      }
    };
    return { intent, override, releaseDraft };
  }

  function isConfirmedRepeat(sample: PlaybackPublication): boolean {
    const {
      video,
      playState,
      syncIntent,
      userInitiated,
      naturalEnd,
      broadcastPlaybackRate,
      now,
      normalizedCurrentVideoUrl,
      currentVideo,
      eventSource,
    } = sample;
    const duplicate = roomConfirmedBroadcast;
    if (
      duplicate &&
      // A -> B -> A: an echo of A cannot confirm the return to A while
      // the intervening B is still in flight.
      lastDispatch?.seq != null &&
      duplicate.seq >= lastDispatch.seq &&
      now - duplicate.at < args.duplicateBroadcastWindowMs &&
      duplicate.normalizedUrl === normalizedCurrentVideoUrl &&
      duplicate.playState === playState &&
      duplicate.syncIntent === syncIntent &&
      duplicate.userInitiated === userInitiated &&
      duplicate.naturalEnd === (naturalEnd === true) &&
      Math.abs(duplicate.currentTime - video.currentTime) <=
        DUPLICATE_BROADCAST_TIME_EPSILON_SECONDS &&
      Math.abs(duplicate.playbackRate - broadcastPlaybackRate) <= 0.01 &&
      args.runtimeState.intendedPlayState === playState &&
      Math.abs(
        args.runtimeState.intendedPlaybackRate - broadcastPlaybackRate,
      ) <= 0.01
    ) {
      seeks.cancel();
      // Skipping the *message* must not skip the local-intent guard. That
      // window (playback-apply's `ignore-local-guard`) is what stops a stale
      // remote `playing` from overriding a pause we just made; the repeats a
      // player event emits used to keep pushing it forward, so dropping them
      // silently would shorten the protection.
      if (sample.kind !== "progress") {
        args.runtimeState.pendingLocalIntent = null;
        args.runtimeState.lastLocalIntentAt = now;
        args.runtimeState.lastLocalIntentPlayState = playState;
      }
      args.logHeartbeatMessage(
        duplicateBroadcastLogState,
        `${playState}|${normalizedCurrentVideoUrl ?? currentVideo.url}`,
        `Skipped duplicate playback update playState=${playState} url=${currentVideo.url} t=${video.currentTime.toFixed(2)} source=${eventSource} sinceMs=${now - duplicate.at}`,
        now,
      );
      return true;
    }
    return false;
  }

  async function sampleProgress(sample: PlaybackPublication): Promise<void> {
    const state = args.runtimeState;
    if (currentLocalIntent(state)) return;
    if (
      progress?.current() &&
      progress.latest.normalizedCurrentVideoUrl ===
        sample.normalizedCurrentVideoUrl
    ) {
      progress.latest = sample;
      return;
    }
    const { video } = sample;
    const isCurrentPlayer = capturePlaybackTarget(
      state,
      video,
      args.getVideoElement,
    );
    const { lastExplicitUserAction, programmaticApplyAt, lastForcedPauseAt } =
      state;
    const reservation = {
      latest: sample,
      // The next control might still be resolving its page. Its gesture
      // already supersedes this sample, even before it reaches publish().
      current: () =>
        isCurrentPlayer() &&
        state.lastExplicitUserAction === lastExplicitUserAction &&
        state.programmaticApplyAt === programmaticApplyAt &&
        state.lastForcedPauseAt === lastForcedPauseAt,
    };
    progress = reservation;
    const seq = await reserveSequence();
    if (progress !== reservation) return;
    progress = null;
    const now = monotonicNow();
    if (
      seq === null ||
      !reservation.current() ||
      currentLocalIntent(state) ||
      !args.isLiveProgress(reservation.latest, now)
    )
      return;
    // Sample the live position at the same instant as the dispatch stamp.
    return dispatch({
      ...reservation.latest,
      reservedSeq: seq,
      now,
    });
  }

  async function publish(sample: PlaybackPublication): Promise<void> {
    const { kind, video, eventSource, playState, broadcastPlaybackRate } =
      sample;
    if (
      seeks.isIntermediate(video, eventSource, playState, broadcastPlaybackRate)
    )
      return;
    if (kind !== "progress") progress = null;
    if (isConfirmedRepeat(sample)) return;
    if (kind === "progress") return sampleProgress(sample);
    return dispatch(sample);
  }

  async function dispatch(sample: PlaybackPublication): Promise<void> {
    const {
      kind,
      video,
      currentVideo,
      playState,
      broadcastPlaybackRate,
      syncIntent,
      userInitiated,
      naturalEnd,
      eventSource,
      now,
      validatedSeek,
      reservedSeq,
    } = sample;
    const isCurrentPlayer = capturePlaybackTarget(
      args.runtimeState,
      video,
      args.getVideoElement,
    );
    args.runtimeState.intendedPlayState = playState;
    // Must be the broadcast rate, not the live one. This is what
    // `shouldSuppressUnexpectedPlaybackRateBroadcast` later treats as "expected",
    // so writing the temporary catch-up rate here taught the guard to accept it
    // and disarmed it for every subsequent leak (#238).
    args.runtimeState.intendedPlaybackRate = broadcastPlaybackRate;
    const draft = createPlaybackBroadcastPayload({
      currentVideo,
      currentTime: video.currentTime,
      playState,
      syncIntent,
      naturalEnd,
      userInitiated,
      playbackRate: broadcastPlaybackRate,
      actorId: args.runtimeState.localMemberId ?? "local",
      // Only updatedAt crosses machines. Local deadlines use the monotonic clock.
      updatedAt: Date.now(),
    });
    // Sample and coalesce before yielding to the worker. A seek and its
    // waiting event see the same frozen position only until playback resumes.
    const { intent, override, releaseDraft } = begin(
      draft,
      now,
      kind,
      isCurrentPlayer,
    );
    // A newer control supersedes a held drag. Only seeks have a retry
    // trail. Other media observations can contribute a release sample.
    if (kind === "control" && syncIntent !== "explicit-seek") seeks.cancel();
    else if (
      seeks.defer(video, draft, eventSource, releaseDraft, validatedSeek)
    )
      return;
    lastDispatch = draft;
    const discard = () => {
      if (lastDispatch === draft && draft.seq === null) lastDispatch = null;
      seeks.cancel(draft);
      releaseDraft();
    };
    const { programmaticApplyAt, lastForcedPauseAt } = args.runtimeState;
    const seq = reservedSeq ?? (await reserveSequence());
    if (
      seq === null ||
      seq <= lastReservedSeq ||
      !isCurrentPlayer() ||
      programmaticApplyAt !== args.runtimeState.programmaticApplyAt ||
      lastForcedPauseAt !== args.runtimeState.lastForcedPauseAt
    ) {
      discard();
      return;
    }
    lastReservedSeq = seq;
    // Update only this observation. A newer coalesced target has its own
    // unnumbered draft and must survive the earlier operation's echo.
    draft.seq = seq;
    if (override) override.seq = seq;
    const payload: PlaybackState = { ...draft, seq };
    args.markBroadcastAt(now);

    const dispatchLog = `Dispatch playback update actor=${payload.actorId} playState=${payload.playState} url=${payload.url} delta=0.00 result=dispatch seq=${payload.seq} source=${eventSource} intent=${payload.syncIntent ?? "none"} rate=${payload.playbackRate.toFixed(2)}`;
    if (kind === "progress") {
      args.logHeartbeatMessage(
        dispatchPlaybackLogState,
        `${payload.playState}|${sample.normalizedCurrentVideoUrl ?? payload.url}|dispatch`,
        dispatchLog,
        now,
      );
    } else args.debugLog(dispatchLog);

    const response = await args.sendPlaybackUpdate(payload).catch(() => null);
    if (!response?.ok) {
      discard();
      args.debugLog(
        `Dropped playback update actor=${payload.actorId} playState=${payload.playState} url=${payload.url} delta=0.00 result=${response ? "not-forwarded" : "no-response"} seq=${payload.seq} source=${eventSource} intent=${payload.syncIntent ?? "none"} rate=${payload.playbackRate.toFixed(2)}`,
      );
      return;
    }
    if (intent && args.runtimeState.pendingLocalIntent === intent)
      args.runtimeState.pendingLocalIntent = null;
    const currentLocalVersion = args.runtimeState.lastLocalPlaybackVersion;
    if (
      !isCurrentPlayer() ||
      (currentLocalVersion !== null && currentLocalVersion.seq > payload.seq)
    ) {
      args.debugLog(
        `Ignored stale playback update acknowledgement seq=${payload.seq}`,
      );
      return;
    }
    // A rejected repeat must not erase a pause that did make it to the wire.
    if (kind !== "progress" && now >= args.runtimeState.lastLocalIntentAt) {
      args.runtimeState.lastLocalIntentAt = now;
      args.runtimeState.lastLocalIntentPlayState = playState;
    }
    args.runtimeState.lastLocalPlaybackVersion = {
      serverTime: payload.serverTime,
      seq: payload.seq,
    };

    if (
      args.shouldLogHeartbeat(
        args.broadcastLogState,
        `${playState}|${args.normalizeUrl(currentVideo.url) ?? currentVideo.url}`,
        now,
      )
    ) {
      args.debugLog(
        `Broadcast playback ${formatPlaybackDiagnostic({
          actor: payload.actorId,
          playState,
          url: currentVideo.url,
          localTime: video.currentTime,
          targetTime: payload.currentTime,
          result: "broadcast",
          extra: `seq=${payload.seq} source=${eventSource} intent=${payload.syncIntent ?? "none"} rate=${payload.playbackRate.toFixed(2)}`,
        })}`,
      );
    }
  }

  return { publish, confirm, reset, setPlayerPointer: seeks.setPlayerPointer };
}
