import { createPlaybackFeedback } from "./playback-feedback";
import { createPlaybackDecision } from "./playback-decision";
import type { SyncOptions } from "./sync-options";
import { createPlaybackPublisher } from "./playback-publisher";
import {
  createPlaybackDiagnostics,
  formatPlaybackDiagnostic,
} from "./playback-diagnostics";
import { capturePlaybackTarget, playbackPermission } from "./playback-session";
import type {
  PlaybackState,
  RoomState,
  SharedVideo,
} from "@bili-syncplay/protocol";
import type { SharedVideoToastPayload } from "../shared/messages";
import {
  applyPendingPlaybackApplication as applyPendingPlaybackApplicationWithBinding,
  createProgrammaticPlaybackSignature,
  forcePauseVideo,
  getReportedPlayState,
} from "./player-binding";
import {
  decidePlaybackReconcileMode,
  formatPlaybackReconcileDecision,
  shouldTreatAsExplicitSeek,
} from "./playback-reconcile";
import { createRoomStateApplyController } from "./room-state-apply-controller";
import { shouldApplySelfPlayback as shouldApplySelfPlaybackGuard } from "./sync-guards";
import { type SeekDelivery } from "./seek-broadcast-controller";
import { createSoftApplyController } from "./soft-apply-controller";
import { createPendingLocalOverrideController } from "./pending-local-override";
import { invalidatePlaybackContext } from "./runtime-state";
import type {
  ContentRuntimeState,
  LocalPlaybackEventSource,
  ProgrammaticApplyScope,
} from "./runtime-state";

export interface SyncController {
  setPlayerPointer(press: ContentRuntimeState["playerPointer"]): void;
  resetPlaybackDelivery(): void;
  resetPlaybackSyncState(reason: string): void;
  hasRecentRemoteStopIntent(currentVideoUrl: string): boolean;
  cancelActiveSoftApply(video: HTMLVideoElement | null, reason: string): void;
  maintainActiveSoftApply(video: HTMLVideoElement): void;
  /**
   * The room's base rate while a catch-up is running for this url, else `null`.
   * Exposed because `playback:update` is not the only wire path that carries a
   * playback rate — `video:share` does too, and the server persists it — so every
   * payload builder has to be able to report the base rate instead of the
   * element's temporary one (#238).
   */
  getActiveCorrectionBaseRate(normalizedUrl: string | null): number | null;
  applyPendingPlaybackApplication(video: HTMLVideoElement): void;
  broadcastPlayback(
    video: HTMLVideoElement,
    eventSource?: LocalPlaybackEventSource,
    naturalEnd?: boolean,
  ): Promise<void>;
  broadcastConfirmedPlayback(
    video: HTMLVideoElement,
    currentVideo: SharedVideo,
    eventSource?: LocalPlaybackEventSource,
    naturalEnd?: boolean,
  ): Promise<void>;
  applyRoomState(
    state: RoomState,
    shareToast?: SharedVideoToastPayload | null,
  ): Promise<void>;
  hydrateRoomState(): Promise<void>;
  scheduleHydrationRetry(delayMs?: number): void;
  notifyVideoElementBound(): void;
  resetHydrationRetry(): void;
  destroy(): void;
}

export function createSyncController(args: SyncOptions): SyncController {
  const monotonicNow = () => args.getMonotonicNow?.() ?? performance.now();
  const ignoredRemotePlaybackLogState = { key: null as string | null, at: 0 };
  const { logHeartbeatMessage, trace } = createPlaybackDiagnostics(
    args,
    monotonicNow,
  );

  function activatePauseHold(durationMs = args.pauseHoldMs): void {
    args.runtimeState.pauseHoldUntil = monotonicNow() + durationMs;
  }

  /**
   * The play state this client would publish for `video` right now. Every
   * reporter in this file — the broadcast funnel and each diagnostic trace —
   * reads it from here so a trace can never disagree with the message it
   * describes. See {@link getReportedPlayState}.
   */
  function reportedPlayState(
    video: HTMLVideoElement,
    now = monotonicNow(),
  ): PlaybackState["playState"] {
    return getReportedPlayState({
      video,
      pauseClassifiedAsBuffer: args.runtimeState.pauseClassifiedAsBuffer,
      pauseStartedAt: args.runtimeState.pauseStartedAt,
      now,
      bufferPauseUpgradeMs: args.bufferPauseUpgradeMs,
    });
  }

  function armProgrammaticApplyWindow(
    signature: ReturnType<typeof createProgrammaticPlaybackSignature>,
    reason: "pending" | "apply",
    actorId = "system",
    scope: ProgrammaticApplyScope = "all",
  ): void {
    // Normalize the signature url at the single write point so every consumer
    // (programmatic-event guard, programmatic-paused window, programmatic
    // ratechange detection) compares it against the equally normalized current
    // url. The raw playback url can differ from its normalized form (e.g.
    // festival/watchlater shares resolve to /video/...), and a mismatch would
    // make our own programmatic rate/seek echoes look like genuine user actions.
    const normalizedSignatureUrl =
      args.normalizeUrl(signature.url) ?? signature.url;
    args.runtimeState.programmaticApplySignature = {
      ...signature,
      url: normalizedSignatureUrl,
    };
    args.runtimeState.programmaticApplyAt = monotonicNow();
    args.runtimeState.programmaticApplyScope = scope;
    args.runtimeState.programmaticApplyUntil =
      monotonicNow() + args.programmaticApplyWindowMs;
    args.debugLog(
      `Programmatic apply window armed actor=${actorId} playState=${signature.playState} url=${signature.url} delta=n/a result=${reason} scope=${scope} until=${args.runtimeState.programmaticApplyUntil}`,
    );
  }

  const softApply = createSoftApplyController({
    runtimeState: args.runtimeState,
    normalizeUrl: args.normalizeUrl,
    getVideoElement: args.getVideoElement,
    debugLog: args.debugLog,
    userGestureGraceMs: args.userGestureGraceMs,
    programmaticApplyWindowMs: args.programmaticApplyWindowMs,
    bufferPauseUpgradeMs: args.bufferPauseUpgradeMs,
    getMonotonicNow: args.getMonotonicNow,
    armProgrammaticApplyWindow,
  });

  const feedback = createPlaybackFeedback(
    args,
    monotonicNow,
    logHeartbeatMessage,
  );
  const {
    clearRemoteFollowPlayingWindow,
    rememberRemoteFollowPlayingWindow,
    hasRecentRemoteStopIntent,
    rememberRemotePlaybackForSuppression,
  } = feedback;
  const { decide: decidePlayback, isLiveProgress } = createPlaybackDecision(
    args,
    softApply,
    feedback,
    reportedPlayState,
  );

  const pendingLocalOverride = createPendingLocalOverrideController({
    runtimeState: args.runtimeState,
    normalizeUrl: args.normalizeUrl,
    getMonotonicNow: args.getMonotonicNow,
    debugLog: args.debugLog,
  });

  const publisher = createPlaybackPublisher({
    ...args,
    monotonicNow,
    isLiveProgress,
    pendingLocalOverride,
    logHeartbeatMessage,
    refresh: () => roomStateApplyController.scheduleHydrationRetry(0),
    resample: (video, current, mode, seq) =>
      broadcastPlaybackWithIdentity(
        video,
        mode === "sample" ? "manual" : "seeked",
        false,
        current,
        mode === "sample" ? undefined : mode,
        seq,
      ),
  });

  // A transport interruption retires the old socket's work. The player,
  // navigation anchor and natural-end evidence still belong to this page.
  function resetPlaybackDelivery(): void {
    invalidatePlaybackContext(args.runtimeState);
    publisher.reset();
    roomStateApplyController.clearDeferredRemotePaused();
    args.lastAppliedVersionByActor.clear();
    clearRemoteFollowPlayingWindow();
    args.runtimeState.suppressedRemotePlayback = null;
    args.runtimeState.recentRemotePlayingIntent = null;
    args.runtimeState.pendingPlaybackApplication = null;
  }

  function resetPlaybackSyncState(reason: string): void {
    resetPlaybackDelivery();
    softApply.cancelActiveSoftApply(args.getVideoElement(), `reset:${reason}`);
    args.runtimeState.programmaticApplyUntil = 0;
    args.runtimeState.programmaticApplyAt = 0;
    args.runtimeState.programmaticApplyScope = "all";
    args.runtimeState.programmaticApplySignature = null;
    softApply.clearSoftApplyCooldown();
    args.runtimeState.intendedPlaybackRate = 1;
    // The pause classification (`lastBufferSignalAt`, `pauseStartedAt`,
    // `pauseClassifiedAsBuffer`) is deliberately NOT cleared here. It describes
    // the local `<video>` element, and this reset runs for room-level events —
    // above all the confirmation of our OWN share, which does not end the pause
    // the element is sitting in. Clearing it there discarded the evidence the
    // pending buffer-pause upgrade verifies itself against, so the upgrade that
    // should have corrected the room's `buffering` to `paused` dropped silently
    // on every share (#258). A real navigation still clears it, through
    // `resetUserGestureState`, which is where the element genuinely changes.
    args.runtimeState.lastNonSharedGuardUrl = null;
    args.runtimeState.lastExplicitPlaybackAction = null;
    // Preserve the user's authorization to keep watching a non-shared local video
    // they manually started when this reset is a remote shared-url switch and they
    // are STILL on that very video. Otherwise the periodic non-shared load-pause
    // guard would re-pause an active local watch just because another member moved
    // the room to a different shared video. A genuine navigation away still clears
    // it (the navigation reset), and on the shared/other page it is harmless.
    const resolvedCurrentUrl = args.normalizeUrl(args.getSharedVideo()?.url);
    const keepNonSharedAuthorization =
      resolvedCurrentUrl !== null &&
      resolvedCurrentUrl === args.runtimeState.explicitNonSharedPlaybackUrl;
    if (!keepNonSharedAuthorization) {
      args.runtimeState.explicitNonSharedPlaybackUrl = null;
      args.runtimeState.nonSharerAutoplayHoldUrl = null;
    }
    args.runtimeState.suppressedLocalEndPauseUrl = null;
    args.runtimeState.suppressedLocalEndPauseUntil = 0;
    args.runtimeState.postNavigationAnchorSharedUrl = null;
    args.runtimeState.postNavigationAnchorSetAt = 0;
    args.runtimeState.sharerEndedSuppressionUrl = null;
    args.runtimeState.sharerEndedSuppressionUntil = 0;
    args.runtimeState.sharerEndedSuppressionArmedAt = 0;
    args.runtimeState.sharedVideoNaturalEndUrl = null;
    args.runtimeState.sharedVideoNaturalEndAt = 0;
    args.debugLog(`Reset playback sync state: ${reason}`);
  }

  function applyPendingPlaybackApplication(video: HTMLVideoElement): void {
    const pending = args.runtimeState.pendingPlaybackApplication;
    const result = applyPendingPlaybackApplicationWithBinding({
      video,
      pendingPlaybackApplication: pending,
      // While a catch-up is running for this video, converge on the drift
      // instead of stopping as soon as it re-enters the (much wider) band that
      // triggered the catch-up in the first place.
      hasActiveCatchUp:
        pending !== null &&
        softApply.isActiveRateOnlyCatchUp(args.normalizeUrl(pending.url)),
      hasActiveCorrectionSession:
        pending !== null &&
        softApply.hasActiveCorrectionSession(args.normalizeUrl(pending.url)),
      clearPendingPlaybackApplication: () => {
        args.runtimeState.pendingPlaybackApplication = null;
      },
      onPlaybackAdjusted: (adjustment, playback) => {
        // A `rate-only` catch-up that actually inflates the playback rate above
        // the base rate must self-restore just like `soft-apply`: it bumps the
        // rate to close drift but never writes time, so if no corrective remote
        // update follows (e.g. the sharer keeps playing steadily after an
        // autoplay-next), the elevated rate would otherwise persist and the
        // playhead would run ahead forever. Registering it as an active
        // soft-apply session lets the existing convergence/timeout machinery
        // restore `restorePlaybackRate` once the local time catches up.
        const isSelfRestoringRateAdjust =
          adjustment.mode === "soft-apply" ||
          (adjustment.mode === "rate-only" &&
            Math.abs(adjustment.playbackRate - adjustment.restorePlaybackRate) >
              0.01);
        // A frozen `buffering` snapshot never moves the playhead, so it must
        // not tear down an in-flight catch-up (see the early return below).
        //
        // Clearing the cooldown is a separate question: that bookkeeping may
        // only be skipped when the apply genuinely wrote nothing. A buffering
        // update still carries the room's rate (and an `explicit-ratechange`
        // always applies), so treating those as no-ops would keep a stale
        // cooldown alive — and `shouldSuppressByCooldown` only screens
        // `playing` updates, so the next real position correction would be
        // suppressed with nothing to clear it.
        const isBufferingApply =
          adjustment.reason === "buffering-not-authoritative";
        if (
          !isSelfRestoringRateAdjust &&
          !(isBufferingApply && !adjustment.didChange)
        ) {
          softApply.clearSoftApplyCooldown();
        }
        args.debugLog(
          `Playback reconcile actor=${playback.actorId} playState=${playback.playState} url=${playback.url} ${formatPlaybackReconcileDecision(
            {
              mode: adjustment.mode,
              reason: adjustment.reason,
              delta: adjustment.delta,
            },
          )} wroteTime=${adjustment.didWriteCurrentTime} wroteRate=${adjustment.didWritePlaybackRate} targetTime=${adjustment.targetTime.toFixed(2)} appliedTime=${adjustment.currentTime.toFixed(2)} appliedRate=${adjustment.playbackRate.toFixed(2)} restoreRate=${adjustment.restorePlaybackRate.toFixed(2)}`,
        );
        if (isBufferingApply) {
          return;
        }
        if (isSelfRestoringRateAdjust) {
          const driftSeconds = Math.abs(
            adjustment.targetTime - adjustment.currentTime,
          );
          const isSoftApply = adjustment.mode === "soft-apply";
          // A rate-only catch-up only nudges the rate, so unlike a real
          // soft-apply it must NOT arm the soft-apply cooldown (doing so would
          // suppress the next genuine remote reconcile and leave residual drift
          // behind), and it must restore by relative-drift closure rather than
          // by reaching the now-stale snapshot target.
          softApply.upsertActiveSoftApply(playback, driftSeconds, {
            armCooldownOnConverge: isSoftApply,
            relativeDriftClose: isSoftApply
              ? undefined
              : {
                  driftSeconds,
                  rateOffsetSeconds:
                    adjustment.playbackRate - adjustment.restorePlaybackRate,
                },
          });
          return;
        }
        softApply.cancelActiveSoftApply(
          args.getVideoElement(),
          `apply-${adjustment.mode}`,
        );
      },
      markProgrammaticApply: (_signature, playback) => {
        armProgrammaticApplyWindow(_signature, "apply", playback.actorId);
      },
      debugLog: args.debugLog,
    });
    if (
      result.applied &&
      !result.didChange &&
      result.adjustment?.mode === "ignore"
    ) {
      args.debugLog(
        `Skipped noop playback apply because reconcile stayed within ignore threshold reason=${result.adjustment.reason} delta=${result.adjustment.delta.toFixed(2)}`,
      );
    }
  }

  function logIgnoredRemotePlayback(argsForLog: {
    playback: PlaybackState;
    video: HTMLVideoElement;
    result: string;
    extra?: string;
  }): void {
    logHeartbeatMessage(
      ignoredRemotePlaybackLogState,
      `${argsForLog.playback.actorId}|${argsForLog.playback.playState}|${argsForLog.result}|${args.normalizeUrl(argsForLog.playback.url) ?? argsForLog.playback.url}`,
      `Ignored remote playback ${formatPlaybackDiagnostic({
        actor: argsForLog.playback.actorId,
        playState: argsForLog.playback.playState,
        url: argsForLog.playback.url,
        localTime: argsForLog.video.currentTime,
        targetTime: argsForLog.playback.currentTime,
        result: argsForLog.result,
        extra: argsForLog.extra,
      })}`,
    );
  }

  function shouldApplySelfPlayback(
    video: HTMLVideoElement,
    playback: PlaybackState,
  ): boolean {
    return shouldApplySelfPlaybackGuard({
      videoPaused: video.paused,
      videoCurrentTime: video.currentTime,
      videoPlaybackRate: video.playbackRate,
      playback,
    });
  }

  function shouldIgnoreRemotePlaybackApply(
    video: HTMLVideoElement,
    playback: PlaybackState,
    isSelfPlayback: boolean,
  ): boolean {
    if (isSelfPlayback || playback.playState !== "playing" || video.paused) {
      return false;
    }

    if (Math.abs(video.playbackRate - playback.playbackRate) > 0.01) {
      return false;
    }

    const reconcileDecision = decidePlaybackReconcileMode({
      localCurrentTime: video.currentTime,
      targetTime: playback.currentTime,
      playState: playback.playState,
      isExplicitSeek: shouldTreatAsExplicitSeek({
        syncIntent: playback.syncIntent,
        playState: playback.playState,
      }),
    });

    return reconcileDecision.mode === "ignore";
  }

  function enforceRemotePause(
    video: HTMLVideoElement,
    currentVideo: SharedVideo,
  ) {
    const playbackContextGeneration =
      args.runtimeState.playbackContextGeneration;
    const normalizedCurrentVideoUrl = args.normalizeUrl(currentVideo.url);
    args.runtimeState.intendedPlayState = "paused";
    const remoteStopRoomCode = args.runtimeState.activeRoomCode;
    const remoteStopGestureAt = args.runtimeState.lastUserGestureInPlayerAt;
    window.setTimeout(() => {
      if (
        playbackContextGeneration !==
          args.runtimeState.playbackContextGeneration ||
        args.getVideoElement() !== video ||
        args.runtimeState.activeRoomCode !== remoteStopRoomCode ||
        args.normalizeUrl(args.getSharedVideo()?.url) !==
          normalizedCurrentVideoUrl ||
        args.runtimeState.lastUserGestureInPlayerAt !== remoteStopGestureAt ||
        args.runtimeState.intendedPlayState !== "paused" ||
        !hasRecentRemoteStopIntent(currentVideo.url) ||
        video.paused
      ) {
        return;
      }
      forcePauseVideo({
        runtimeState: args.runtimeState,
        video,
        getMonotonicNow: monotonicNow,
      });
    }, 0);
  }

  async function broadcastPlaybackWithIdentity(
    video: HTMLVideoElement,
    eventSource: LocalPlaybackEventSource = "manual",
    naturalEnd?: boolean,
    confirmedCurrentVideo?: SharedVideo,
    validatedSeek?: SeekDelivery,
    reservedSeq?: number,
  ): Promise<void> {
    const actionAtEvent = args.runtimeState.lastExplicitUserAction;
    const waitingForMember =
      args.runtimeState.activeRoomCode && !args.runtimeState.localMemberId;
    const isCurrentPlayer = capturePlaybackTarget(
      args.runtimeState,
      video,
      args.getVideoElement,
    );
    let now = monotonicNow();
    const permission = playbackPermission(
      args.runtimeState.playbackPhase,
      now - args.runtimeState.lastUserGestureAt < args.userGestureGraceMs,
    );
    if (permission === "local") {
      // Creating a room later must distinguish an ongoing local watch from
      // autoplay. There is no membership to reserve a sequence or send for.
      if (args.getVideoElement() === video) {
        args.runtimeState.intendedPlayState = reportedPlayState(video, now);
        args.runtimeState.intendedPlaybackRate = video.playbackRate;
      }
      return;
    }
    if (permission === "before-hydration" || permission === "hydration-gate") {
      args.debugLog(
        permission === "before-hydration"
          ? "Skip broadcast before hydration ready"
          : `Skip broadcast while waiting for initial room state of ${args.runtimeState.activeRoomCode ?? "unknown-room"}`,
      );
      trace(
        permission,
        video,
        eventSource,
        null,
        reportedPlayState(video, now),
      );
      return;
    }
    if (permission === "gesture") {
      args.debugLog(
        `Allowed user-initiated broadcast while waiting for initial room state of ${args.runtimeState.activeRoomCode ?? "unknown-room"}`,
      );
    }

    const currentVideo =
      confirmedCurrentVideo ?? (await args.getCurrentPlaybackVideo());
    if (
      (eventSource === "timeupdate" &&
        actionAtEvent !== args.runtimeState.lastExplicitUserAction) ||
      !isCurrentPlayer()
    ) {
      args.debugLog(
        "Dropped stale playback broadcast after resolving the current video",
      );
      return;
    }
    // Resolving festival-page identity can cross an async page bridge. All
    // gesture and suppression windows below must be measured from the instant
    // that result is known to still belong to this playback context.
    now = monotonicNow();
    const reported = reportedPlayState(video, now);
    if (!currentVideo) {
      trace("no-current-video", video, eventSource, null, reported);
      return;
    }
    trace("enter", video, eventSource, currentVideo.url, reported);
    const decision = decidePlayback({
      video,
      currentVideo,
      eventSource,
      now,
      naturalEnd,
      confirmed: confirmedCurrentVideo !== undefined,
      validatedSeek,
      reservedSeq,
    });
    if (decision.action === "publish") {
      if (!waitingForMember) return publisher.publish(decision.sample);
      return;
    }
    if (decision.action === "pause") enforceRemotePause(video, currentVideo);
    trace(decision.reason, video, eventSource, currentVideo.url, reported);
  }

  function broadcastPlayback(
    video: HTMLVideoElement,
    eventSource?: LocalPlaybackEventSource,
    naturalEnd?: boolean,
  ): Promise<void> {
    return broadcastPlaybackWithIdentity(video, eventSource, naturalEnd);
  }

  function broadcastConfirmedPlayback(
    video: HTMLVideoElement,
    currentVideo: SharedVideo,
    eventSource?: LocalPlaybackEventSource,
    naturalEnd?: boolean,
  ): Promise<void> {
    return broadcastPlaybackWithIdentity(
      video,
      eventSource,
      naturalEnd,
      currentVideo,
    );
  }

  const roomStateApplyController = createRoomStateApplyController({
    runtimeState: args.runtimeState,
    lastAppliedVersionByActor: args.lastAppliedVersionByActor,
    ignoredSelfPlaybackLogState: args.ignoredSelfPlaybackLogState,
    localIntentGuardMs: args.localIntentGuardMs,
    pauseHoldMs: args.pauseHoldMs,
    initialRoomStatePauseHoldMs: args.initialRoomStatePauseHoldMs,
    userGestureGraceMs: args.userGestureGraceMs,
    remotePauseDebounceMs: args.remotePauseDebounceMs,
    getMonotonicNow: args.getMonotonicNow,
    debugLog: args.debugLog,
    shouldLogHeartbeat: args.shouldLogHeartbeat,
    requestRoomStateHydration: args.requestRoomStateHydration,
    getVideoElement: args.getVideoElement,
    getSharedVideo: args.getSharedVideo,
    normalizeUrl: args.normalizeUrl,
    notifyRoomStateToasts: args.notifyRoomStateToasts,
    maybeShowSharedVideoToast: args.maybeShowSharedVideoToast,
    cancelActiveSoftApply: softApply.cancelActiveSoftApply,
    resetPlaybackDelivery,
    resetPlaybackSyncState,
    activatePauseHold,
    clearRemoteFollowPlayingWindow,
    logIgnoredRemotePlayback,
    getPendingLocalPlaybackOverrideDecision:
      pendingLocalOverride.getPendingLocalPlaybackOverrideDecision,
    shouldCancelActiveSoftApplyForPlayback:
      softApply.shouldCancelActiveSoftApplyForPlayback,
    getActiveCorrectionBaseRate: softApply.getActiveCorrectionBaseRate,
    shouldApplySelfPlayback,
    shouldIgnoreRemotePlaybackApply,
    shouldSuppressRemotePlaybackByCooldown: softApply.shouldSuppressByCooldown,
    rememberRemoteFollowPlayingWindow,
    rememberRemotePlaybackForSuppression,
    armProgrammaticApplyWindow,
    applyPendingPlaybackApplication,
    formatPlaybackDiagnostic,
  });

  /**
   * A `room:state` whose playback is attributed to us is the room telling us it
   * holds that exact state — the only acknowledgement in the protocol that a
   * `playback:update` actually landed. Record it as the dedupe baseline, then
   * hand the state to the normal apply path unchanged.
   */
  async function recordRoomConfirmedBroadcast(
    state: RoomState,
    shareToast?: SharedVideoToastPayload | null,
  ): Promise<void> {
    publisher.confirm(state.playback);
    await roomStateApplyController.applyRoomState(state, shareToast);
  }

  return {
    setPlayerPointer: publisher.setPlayerPointer,
    resetPlaybackDelivery,
    resetPlaybackSyncState,
    hasRecentRemoteStopIntent,
    cancelActiveSoftApply: softApply.cancelActiveSoftApply,
    maintainActiveSoftApply: softApply.maintainActiveSoftApply,
    getActiveCorrectionBaseRate: softApply.getActiveCorrectionBaseRate,
    applyPendingPlaybackApplication,
    broadcastPlayback,
    broadcastConfirmedPlayback,
    applyRoomState: recordRoomConfirmedBroadcast,
    hydrateRoomState: roomStateApplyController.hydrateRoomState,
    scheduleHydrationRetry: roomStateApplyController.scheduleHydrationRetry,
    notifyVideoElementBound: roomStateApplyController.notifyVideoElementBound,
    resetHydrationRetry: roomStateApplyController.resetHydrationRetry,
    destroy() {
      publisher.reset();
      softApply.destroy();
      roomStateApplyController.destroy();
    },
  };
}
