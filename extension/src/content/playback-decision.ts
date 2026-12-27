import type { PlaybackState, SharedVideo } from "@bili-syncplay/protocol";
import type { SyncOptions } from "./sync-options";
import type { LocalPlaybackEventSource } from "./runtime-state";
import type { SoftApplyController } from "./soft-apply-controller";
import type { createPlaybackFeedback } from "./playback-feedback";
import type { SeekDelivery } from "./seek-broadcast-controller";
import {
  formatPlaybackDiagnostic,
  shouldLogBroadcastDetail,
} from "./playback-diagnostics";
import {
  shouldSuppressRemoteFollowupBroadcast as shouldSuppressRemoteFollowupBroadcastGuard,
  shouldSuppressProgrammaticEvent as shouldSuppressProgrammaticEventGuard,
} from "./sync-guards";
import {
  type PlaybackKind,
  classifyPlayback,
  derivePlaybackSyncIntent,
  deriveUserInitiatedPause,
  shouldPauseForNonSharedBroadcast,
} from "./playback-broadcast";

interface Observation {
  video: HTMLVideoElement;
  currentVideo: SharedVideo;
  eventSource: LocalPlaybackEventSource;
  now: number;
  naturalEnd?: boolean;
  confirmed: boolean;
  validatedSeek?: SeekDelivery;
  reservedSeq?: number;
}

export interface PlaybackPublication extends Omit<Observation, "confirmed"> {
  kind: PlaybackKind;
  normalizedCurrentVideoUrl: string | null;
  playState: PlaybackState["playState"];
  broadcastPlaybackRate: number;
  syncIntent: PlaybackState["syncIntent"];
  userInitiated: boolean;
}

type Suppression = {
  action: "ignore";
  reason:
    | "sharer-ended-handoff"
    | "post-navigation-stale-url"
    | "non-shared-page"
    | "local-end-pause-suppress"
    | "programmatic-suppress"
    | "soft-apply-suppress"
    | "unexpected-rate-suppress"
    | "remote-follow-suppress"
    | "local-echo-suppress"
    | "remote-play-transition-suppress";
};

export type PlaybackDecision =
  | Suppression
  | { action: "pause"; reason: "remote-stop-hold" }
  | { action: "publish"; sample: PlaybackPublication };

// All ordinary media events and revalidated seek deliveries take the same
// ordered path. This controller owns no timers or async sends.
export function createPlaybackDecision(
  args: Pick<
    SyncOptions,
    | "runtimeState"
    | "debugLog"
    | "normalizeUrl"
    | "initialRoomStatePauseHoldMs"
    | "userGestureGraceMs"
  >,
  softApply: SoftApplyController,
  feedback: ReturnType<typeof createPlaybackFeedback>,
  reportedPlayState: (
    video: HTMLVideoElement,
    now: number,
  ) => PlaybackState["playState"],
) {
  function logSkip(
    input: Observation,
    playState: PlaybackState["playState"],
    result: string,
    extra?: string,
    targetTime = input.video.currentTime,
  ) {
    if (!shouldLogBroadcastDetail(input.eventSource)) return;
    const diagnostic = formatPlaybackDiagnostic({
      actor: args.runtimeState.localMemberId,
      playState,
      url: input.currentVideo.url,
      localTime: input.video.currentTime,
      targetTime,
      result,
      extra,
    });
    args.debugLog(`Skip broadcast ${diagnostic}`);
  }

  function shouldSuppressUnexpectedPlaybackRateBroadcast(input: {
    playbackRate: number;
    currentVideoUrl: string;
    eventSource: LocalPlaybackEventSource;
    now: number;
  }): boolean {
    const hasRecentExplicitUserAction =
      Boolean(args.runtimeState.lastExplicitUserAction) &&
      input.now - (args.runtimeState.lastExplicitUserAction?.at ?? 0) <
        args.userGestureGraceMs;
    const hasRecentExplicitRatechange =
      args.runtimeState.lastExplicitUserAction?.kind === "ratechange" &&
      input.now - args.runtimeState.lastExplicitUserAction.at <
        args.userGestureGraceMs;

    if (
      hasRecentExplicitRatechange ||
      (hasRecentExplicitUserAction &&
        (input.eventSource === "play" ||
          input.eventSource === "playing" ||
          input.eventSource === "ratechange"))
    ) {
      return false;
    }

    if (
      Math.abs(input.playbackRate - args.runtimeState.intendedPlaybackRate) <=
      0.01
    ) {
      return false;
    }

    args.debugLog(
      `Skip broadcast ${formatPlaybackDiagnostic({
        actor: args.runtimeState.localMemberId,
        playState: "playing",
        url: input.currentVideoUrl,
        localTime: null,
        targetTime: args.runtimeState.intendedPlaybackRate,
        result: `unexpected-rate-${input.eventSource}`,
        extra: `localRate=${input.playbackRate.toFixed(2)} expectedRate=${args.runtimeState.intendedPlaybackRate.toFixed(2)}`,
      })}`,
    );
    return true;
  }

  function getBroadcastPlayState(argsForBroadcast: {
    video: HTMLVideoElement;
    eventSource: LocalPlaybackEventSource;
    now: number;
  }): PlaybackState["playState"] {
    const basePlayState = reportedPlayState(
      argsForBroadcast.video,
      argsForBroadcast.now,
    );
    // Mirrors `derivePlaybackSyncIntent`'s `hasActiveExplicitUserAction`: a seek
    // that predates a forced pause was invalidated by it and is not a user
    // intent any more. The old single branch got this for free from its
    // `intendedPlayState === "playing"` guard (a forced pause leaves that
    // `paused`); the seek-event branch below deliberately drops that guard, so
    // the check has to be stated here instead of inferred.
    //
    // The `programmaticApplyAt` check is the same rule `sync-guards` applies:
    // applying a remote state writes `currentTime`, which echoes back as
    // `seeking`/`seeked`. Those echoes are not a new gesture, but a REAL user
    // seek from moments earlier is still inside the grace window, so without
    // this they would inherit its intent — and because the seek branch returns
    // before the programmatic guard runs, a remote `paused` would be answered
    // with `playing` + `explicit-seek` and restart the room.
    const hasRecentExplicitSeek =
      args.runtimeState.lastExplicitUserAction?.kind === "seek" &&
      args.runtimeState.lastExplicitUserAction.at >
        args.runtimeState.lastForcedPauseAt &&
      args.runtimeState.lastExplicitUserAction.at >=
        args.runtimeState.programmaticApplyAt &&
      argsForBroadcast.now - args.runtimeState.lastExplicitUserAction.at <
        args.userGestureGraceMs;

    // Where the seek STARTED, not where this side is now — the first forced
    // `seeking` broadcast writes `intendedPlayState` back to `playing`, so the
    // current value cannot answer this for the rest of the same seek.
    const seekOrigin = hasRecentExplicitSeek
      ? args.runtimeState.explicitSeekOriginPlayState
      : null;

    // The seek events themselves are the jump, and they always carry
    // `explicit-seek`. Report them as `playing` even when this side was already
    // stalled: that is still a real change of room position, and leaving it as
    // `buffering` makes receivers ahead of the (frozen) target skip it via
    // `buffering-not-authoritative` until the stall resolves (#198).
    //
    // A seek that started from `paused` is excluded: scrubbing a paused video is
    // not a request to play, and forcing it would tell the room to start.
    if (
      hasRecentExplicitSeek &&
      seekOrigin !== "paused" &&
      (argsForBroadcast.eventSource === "seeking" ||
        argsForBroadcast.eventSource === "seeked")
    ) {
      return "playing";
    }

    // The stall events that FOLLOW a seek are a different matter. They are never
    // tagged `explicit-seek`, and their `currentTime` is frozen at the target
    // rather than playing from it, so forcing them to `playing` publishes a
    // frozen position as a healthy one. That is tolerable when the seek came
    // from healthy playback — the stall is the seek's own momentary rebuffer and
    // resolves immediately — but not when this side was already stalled, where
    // it would drag members who already followed the jump back to the frozen
    // target, which is exactly the yank #189 removed.
    if (
      hasRecentExplicitSeek &&
      seekOrigin !== "buffering" &&
      args.runtimeState.intendedPlayState === "playing" &&
      (argsForBroadcast.eventSource === "pause" ||
        argsForBroadcast.eventSource === "waiting" ||
        argsForBroadcast.eventSource === "stalled")
    ) {
      return "playing";
    }

    // The buffer-pause window is NOT re-checked here: `basePlayState` already
    // came from `getReportedPlayState`, which owns that classification for every
    // reporter. Restating it locally is what let the two disagree — the old
    // `intendedPlayState` latch made `basePlayState` `buffering` before this
    // branch could run, so the branch never fired and its window never bounded
    // anything (#258).
    return basePlayState;
  }

  function checkSource(
    input: Observation,
    normalizedCurrentVideoUrl: string | null,
  ): Suppression | null {
    const { video, now, currentVideo, confirmed } = input;
    const reported = reportedPlayState(video, now);
    const sharerEndedUrl = args.runtimeState.sharerEndedSuppressionUrl;
    if (sharerEndedUrl) {
      const expired = now >= args.runtimeState.sharerEndedSuppressionUntil;
      const movedOn = normalizedCurrentVideoUrl !== sharerEndedUrl;
      // Only a gesture that postdates the arming counts as a fresh replay. An
      // older gesture (the sharer dragging to the end / pressing play just
      // before the natural end) precedes the next-episode seek-to-0 we are
      // suppressing, so treating it as a replay would leak that seek out.
      const userReplayed =
        now - args.runtimeState.lastUserGestureAt < args.userGestureGraceMs &&
        args.runtimeState.lastUserGestureAt >
          args.runtimeState.sharerEndedSuppressionArmedAt;
      // Once the local member is no longer the sharer of this URL (e.g. another
      // member re-shared the same URL, which updates the sharer id without
      // changing the URL and so does not run resetPlaybackSyncState), the
      // suppression must release so the new sharer's takeover can be reported.
      const ownershipLost =
        !args.runtimeState.localMemberId ||
        args.runtimeState.activeSharedByMemberId !==
          args.runtimeState.localMemberId;
      if (!expired && !movedOn && !userReplayed && !ownershipLost) {
        logSkip(
          input,
          reported,
          "sharer-ended-handoff",
          `endedUrl=${sharerEndedUrl}`,
        );
        return { action: "ignore", reason: "sharer-ended-handoff" };
      }
      args.runtimeState.sharerEndedSuppressionUrl = null;
      args.runtimeState.sharerEndedSuppressionUntil = 0;
      args.runtimeState.sharerEndedSuppressionArmedAt = 0;
      args.debugLog(
        `Cleared sharer end-of-video suppression (was ${sharerEndedUrl}, expired=${expired} movedOn=${movedOn} userReplayed=${userReplayed} ownershipLost=${ownershipLost})`,
      );
    }
    // Post-navigation settle gate.
    //
    // After in-room SPA navigation, the page bridge can briefly return the
    // previous bangumi's ep_id (because `__INITIAL_STATE__` and friends have
    // not yet refreshed). Broadcasting playback events derived from that
    // stale URL would silently overwrite the existing shared video's state
    // for other clients. Hold off on broadcasts until the page bridge resolves
    // to a URL different from the pre-navigation anchor (or the room's shared
    // video changes via `applyRoomState`, which clears the anchor there). The
    // gate is also bounded by the initial hydration hold so equivalent
    // bangumi /ep and /ss route transitions cannot block broadcasts forever.
    const postNavigationAnchor =
      args.runtimeState.postNavigationAnchorSharedUrl;
    // This gate protects broadcasts whose identity was read from mutable page
    // state after navigation. An event-owned identity carried in by the caller
    // is already confirmed for that event, so the anchor neither applies to it
    // nor gets consumed by it.
    if (postNavigationAnchor && !confirmed) {
      const anchorAge =
        args.runtimeState.postNavigationAnchorSetAt > 0
          ? now - args.runtimeState.postNavigationAnchorSetAt
          : 0;
      if (anchorAge >= args.initialRoomStatePauseHoldMs) {
        args.runtimeState.postNavigationAnchorSharedUrl = null;
        args.runtimeState.postNavigationAnchorSetAt = 0;
        args.debugLog(
          `Cleared post-navigation settle anchor after timeout (was ${postNavigationAnchor}, age=${anchorAge})`,
        );
      } else if (
        normalizedCurrentVideoUrl === null ||
        normalizedCurrentVideoUrl === postNavigationAnchor
      ) {
        logSkip(
          input,
          reported,
          "post-navigation-stale-url",
          `anchor=${postNavigationAnchor}`,
        );
        return { action: "ignore", reason: "post-navigation-stale-url" };
      }
      if (args.runtimeState.postNavigationAnchorSharedUrl) {
        args.runtimeState.postNavigationAnchorSharedUrl = null;
        args.runtimeState.postNavigationAnchorSetAt = 0;
        args.debugLog(
          `Cleared post-navigation settle anchor (was ${postNavigationAnchor}, now broadcasting ${normalizedCurrentVideoUrl})`,
        );
      }
    }
    if (
      args.runtimeState.activeRoomCode &&
      args.runtimeState.activeSharedUrl &&
      normalizedCurrentVideoUrl !== args.runtimeState.activeSharedUrl
    ) {
      if (
        normalizedCurrentVideoUrl !== args.runtimeState.lastNonSharedGuardUrl &&
        normalizedCurrentVideoUrl !== null
      ) {
        args.runtimeState.lastNonSharedGuardUrl = normalizedCurrentVideoUrl;
        args.runtimeState.lastExplicitPlaybackAction = null;
      }
      if (
        shouldPauseForNonSharedBroadcast({
          activeRoomCode: args.runtimeState.activeRoomCode,
          activeSharedUrl: args.runtimeState.activeSharedUrl,
          normalizedCurrentVideoUrl,
          explicitNonSharedPlaybackUrl:
            args.runtimeState.explicitNonSharedPlaybackUrl,
          playState: reported,
          lastExplicitPlaybackAction:
            args.runtimeState.lastExplicitPlaybackAction,
          now,
          userGestureGraceMs: args.userGestureGraceMs,
        })
      ) {
        args.debugLog(
          `Suppressed non-shared playback broadcast for ${currentVideo.url}`,
        );
      }
      return { action: "ignore", reason: "non-shared-page" };
    }

    args.runtimeState.lastNonSharedGuardUrl = null;

    return null;
  }

  // A temporary catch-up rate belongs to this player alone (#238). A
  // genuine speed-menu gesture ends the correction before this decision.
  function reportedRate(video: HTMLVideoElement, url: string | null) {
    return softApply.getActiveCorrectionBaseRate(url) ?? video.playbackRate;
  }

  // A player can change before its waiting or ratechange handler runs.
  // Revalidate the sampled state without consuming another gesture.
  function isLiveProgress(sample: PlaybackPublication, now: number) {
    const { video, normalizedCurrentVideoUrl, broadcastPlaybackRate } = sample;
    return (
      !video.seeking &&
      !video.ended &&
      reportedPlayState(video, now) === "playing" &&
      reportedRate(video, normalizedCurrentVideoUrl) === broadcastPlaybackRate
    );
  }

  function decide(input: Observation): PlaybackDecision {
    const {
      video,
      eventSource,
      now,
      currentVideo,
      naturalEnd,
      validatedSeek,
      reservedSeq,
    } = input;
    const normalizedCurrentVideoUrl = args.normalizeUrl(currentVideo.url);
    const excluded = checkSource(input, normalizedCurrentVideoUrl);
    if (excluded) return excluded;
    const hasRecentExplicitResumeIntent =
      (args.runtimeState.lastExplicitUserAction?.kind === "play" ||
        args.runtimeState.lastExplicitUserAction?.kind === "seek") &&
      now - args.runtimeState.lastExplicitUserAction.at <
        args.userGestureGraceMs;
    const playState = getBroadcastPlayState({
      video,
      eventSource,
      now,
    });
    const hasExplicitUserActionAfterForcedPause = Boolean(
      args.runtimeState.lastExplicitUserAction &&
      args.runtimeState.lastExplicitUserAction.at >
        args.runtimeState.lastForcedPauseAt &&
      now - args.runtimeState.lastExplicitUserAction.at <
        args.userGestureGraceMs,
    );
    if (
      eventSource === "pause" &&
      playState === "paused" &&
      args.runtimeState.suppressedLocalEndPauseUrl &&
      now < args.runtimeState.suppressedLocalEndPauseUntil &&
      normalizedCurrentVideoUrl ===
        args.runtimeState.suppressedLocalEndPauseUrl &&
      !hasExplicitUserActionAfterForcedPause
    ) {
      args.debugLog(
        `Skip broadcast ${formatPlaybackDiagnostic({
          actor: args.runtimeState.localMemberId,
          playState,
          url: currentVideo.url,
          localTime: video.currentTime,
          targetTime: video.currentTime,
          result: "local-end-pause-suppress",
        })}`,
      );
      return { action: "ignore", reason: "local-end-pause-suppress" };
    }
    if (
      args.runtimeState.suppressedLocalEndPauseUrl &&
      now >= args.runtimeState.suppressedLocalEndPauseUntil
    ) {
      args.runtimeState.suppressedLocalEndPauseUrl = null;
      args.runtimeState.suppressedLocalEndPauseUntil = 0;
    }
    const programmaticDecision = shouldSuppressProgrammaticEventGuard({
      programmaticApplyUntil: args.runtimeState.programmaticApplyUntil,
      programmaticApplyAt: args.runtimeState.programmaticApplyAt,
      programmaticApplyScope: args.runtimeState.programmaticApplyScope,
      programmaticApplySignature: args.runtimeState.programmaticApplySignature,
      normalizedCurrentUrl: normalizedCurrentVideoUrl,
      playState,
      currentTime: video.currentTime,
      playbackRate: video.playbackRate,
      eventSource,
      lastExplicitUserAction: args.runtimeState.lastExplicitUserAction,
      now,
      userGestureGraceMs: args.userGestureGraceMs,
    });
    args.runtimeState.programmaticApplyUntil =
      programmaticDecision.nextProgrammaticApplyUntil;
    args.runtimeState.programmaticApplySignature =
      programmaticDecision.nextProgrammaticApplySignature;
    if (programmaticDecision.shouldSuppress) {
      logSkip(
        input,
        playState,
        `programmatic-${eventSource}`,
        undefined,
        programmaticDecision.nextProgrammaticApplySignature?.currentTime,
      );
      return { action: "ignore", reason: "programmatic-suppress" };
    }
    if (
      hasExplicitUserActionAfterForcedPause &&
      (eventSource === "play" ||
        eventSource === "playing" ||
        eventSource === "pause" ||
        eventSource === "seeking" ||
        eventSource === "seeked" ||
        eventSource === "ratechange")
    ) {
      args.debugLog(
        `Allowed explicit user event actor=${args.runtimeState.localMemberId ?? "local"} playState=${playState} url=${currentVideo.url} delta=n/a result=${eventSource}`,
      );
    }
    // A genuine non-playing state (real stall / pause) interrupting a *pure*
    // rate-only catch-up: abandon the catch-up before any suppression runs. This
    // restores the base rate so the authoritative payload carries the steady
    // rate (not the temporary catch-up rate), drops the active session so it
    // can no longer suppress the broadcast, and clears the remote-follow window
    // since a real local stall is positive evidence, not a follow echo. Without
    // this the buffering/paused would be swallowed and/or leak the catch-up rate
    // into room state.
    if (
      playState !== "playing" &&
      softApply.isActiveRateOnlyCatchUp(normalizedCurrentVideoUrl)
    ) {
      softApply.cancelActiveSoftApply(video, "buffer-interrupt");
      feedback.clearRemoteFollowPlayingWindow();
      args.debugLog(
        `Abandoned rate-only catch-up for real ${playState} url=${currentVideo.url} source=${eventSource}`,
      );
    }
    if (
      softApply.shouldSuppressActiveSoftApplyBroadcast({
        normalizedCurrentUrl: normalizedCurrentVideoUrl,
        playState,
        eventSource,
        now,
      })
    ) {
      args.debugLog(
        `Skip broadcast ${formatPlaybackDiagnostic({
          actor: args.runtimeState.localMemberId,
          playState,
          url: currentVideo.url,
          localTime: null,
          targetTime: video.currentTime,
          result: `soft-apply-follow-${eventSource}`,
        })}`,
      );
      return { action: "ignore", reason: "soft-apply-suppress" };
    }
    const broadcastPlaybackRate = reportedRate(
      video,
      normalizedCurrentVideoUrl,
    );
    if (
      shouldSuppressUnexpectedPlaybackRateBroadcast({
        playbackRate: broadcastPlaybackRate,
        currentVideoUrl: currentVideo.url,
        eventSource,
        now,
      })
    ) {
      return { action: "ignore", reason: "unexpected-rate-suppress" };
    }
    const followupDecision = shouldSuppressRemoteFollowupBroadcastGuard({
      remoteFollowPlayingUntil: args.runtimeState.remoteFollowPlayingUntil,
      remoteFollowPlayingUrl: args.runtimeState.remoteFollowPlayingUrl,
      normalizedCurrentUrl: normalizedCurrentVideoUrl,
      playState,
      eventSource,
      lastExplicitUserAction: args.runtimeState.lastExplicitUserAction,
      now,
      userGestureGraceMs: args.userGestureGraceMs,
    });
    args.runtimeState.remoteFollowPlayingUntil =
      followupDecision.nextRemoteFollowPlayingUntil;
    args.runtimeState.remoteFollowPlayingUrl =
      followupDecision.nextRemoteFollowPlayingUrl;
    if (followupDecision.shouldSuppress) {
      logSkip(input, playState, `remote-follow-${eventSource}`);
      return { action: "ignore", reason: "remote-follow-suppress" };
    }

    if (
      playState === "playing" &&
      feedback.hasRecentRemoteStopIntent(currentVideo.url) &&
      !hasRecentExplicitResumeIntent &&
      now - args.runtimeState.lastUserGestureInPlayerAt >=
        args.userGestureGraceMs
    ) {
      args.debugLog(
        `Skip broadcast ${formatPlaybackDiagnostic({
          actor: args.runtimeState.localMemberId,
          playState,
          url: currentVideo.url,
          localTime: video.currentTime,
          targetTime: video.currentTime,
          result: "remote-stop-hold",
        })}`,
      );
      return { action: "pause", reason: "remote-stop-hold" };
    }
    if (feedback.shouldSuppressLocalEcho(video, currentVideo, playState)) {
      return { action: "ignore", reason: "local-echo-suppress" };
    }
    if (
      feedback.shouldSuppressRemotePlayTransition(
        currentVideo,
        playState,
        video.currentTime,
      )
    ) {
      return { action: "ignore", reason: "remote-play-transition-suppress" };
    }

    // A held seek can outlast the window for inferring intent from a new
    // DOM event. The queued action was revalidated after resolving the page.
    const syncIntent = validatedSeek
      ? "explicit-seek"
      : derivePlaybackSyncIntent({
          eventSource,
          lastExplicitUserAction: args.runtimeState.lastExplicitUserAction,
          lastForcedPauseAt: args.runtimeState.lastForcedPauseAt,
          now,
          userGestureGraceMs: args.userGestureGraceMs,
        });
    const userInitiated = deriveUserInitiatedPause({
      eventSource,
      playState,
      lastExplicitUserAction: args.runtimeState.lastExplicitUserAction,
      lastForcedPauseAt: args.runtimeState.lastForcedPauseAt,
      programmaticApplyUntil: args.runtimeState.programmaticApplyUntil,
      // A ratechange-scoped window only restored a playback rate, so its
      // signature playState is incidental (it is whatever the element happened
      // to be doing) and must not veto the user-initiated flag on a real pause.
      programmaticApplyPlayState:
        args.runtimeState.programmaticApplyScope === "all"
          ? (args.runtimeState.programmaticApplySignature?.playState ?? null)
          : null,
      now,
      userGestureGraceMs: args.userGestureGraceMs,
    });

    const kind = classifyPlayback({
      eventSource,
      playState,
      syncIntent,
      userInitiated,
      naturalEnd,
    });
    return {
      action: "publish",
      sample: {
        kind,
        video,
        currentVideo,
        normalizedCurrentVideoUrl,
        playState,
        broadcastPlaybackRate,
        syncIntent,
        userInitiated,
        naturalEnd,
        eventSource,
        now,
        validatedSeek,
        reservedSeq,
      },
    };
  }

  return { decide, isLiveProgress };
}
