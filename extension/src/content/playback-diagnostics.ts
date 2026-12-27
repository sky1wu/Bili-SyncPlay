import type { PlaybackState } from "@bili-syncplay/protocol";
import type { LocalPlaybackEventSource } from "./runtime-state";
import { hasGestureBeenRecorded } from "./runtime-state";
import type { SyncOptions } from "./sync-options";

export function formatPlaybackDiagnostic(argsForLog: {
  actor?: string | null;
  playState: PlaybackState["playState"];
  url: string;
  localTime?: number | null;
  targetTime: number;
  result: string;
  extra?: string;
}): string {
  const localTime = argsForLog.localTime ?? null;
  const delta =
    localTime === null
      ? "n/a"
      : Math.abs(localTime - argsForLog.targetTime).toFixed(2);
  const parts = [
    `actor=${argsForLog.actor ?? "unknown"}`,
    `playState=${argsForLog.playState}`,
    `url=${argsForLog.url}`,
    `delta=${delta}`,
    `result=${argsForLog.result}`,
  ];
  if (argsForLog.extra) {
    parts.push(argsForLog.extra);
  }
  return parts.join(" ");
}

export function createPlaybackDiagnostics(
  args: Pick<
    SyncOptions,
    "runtimeState" | "debugLog" | "shouldLogHeartbeat" | "normalizeUrl"
  >,
  monotonicNow: () => number,
) {
  function formatBroadcastTrace(argsForTrace: {
    eventSource: LocalPlaybackEventSource;
    currentVideoUrl: string | null;
    normalizedCurrentVideoUrl: string | null;
    playState?: PlaybackState["playState"];
    currentTime?: number;
    playbackRate?: number;
  }): string {
    const pending = args.runtimeState.pendingLocalPlaybackOverride;
    const suppressed = args.runtimeState.suppressedRemotePlayback;
    const explicitAction = args.runtimeState.lastExplicitUserAction;
    const programmatic = args.runtimeState.programmaticApplySignature;

    return [
      `source=${argsForTrace.eventSource}`,
      `url=${argsForTrace.currentVideoUrl ?? "none"}`,
      `normalizedUrl=${argsForTrace.normalizedCurrentVideoUrl ?? "none"}`,
      `playState=${argsForTrace.playState ?? "unknown"}`,
      `t=${argsForTrace.currentTime?.toFixed(2) ?? "n/a"}`,
      `rate=${argsForTrace.playbackRate?.toFixed(2) ?? "n/a"}`,
      `intendedState=${args.runtimeState.intendedPlayState}`,
      `intendedRate=${args.runtimeState.intendedPlaybackRate.toFixed(2)}`,
      `explicitAction=${explicitAction?.kind ?? "none"}@${explicitAction?.at ?? 0}`,
      `lastGestureAt=${
        hasGestureBeenRecorded(args.runtimeState.lastUserGestureAt)
          ? args.runtimeState.lastUserGestureAt
          : "never"
      }`,
      `pendingOverride=${pending ? `${pending.kind}:${pending.seq}@${pending.url}` : "none"}`,
      `remoteFollow=${args.runtimeState.remoteFollowPlayingUrl ?? "none"}@${args.runtimeState.remoteFollowPlayingUntil}`,
      `suppressedRemote=${suppressed ? `${suppressed.playState}@${suppressed.url}` : "none"}`,
      `programmatic=${programmatic ? `${programmatic.playState}@${programmatic.url}` : "none"}@${args.runtimeState.programmaticApplyUntil}`,
      `pauseHoldUntil=${args.runtimeState.pauseHoldUntil}`,
    ].join(" ");
  }

  function logHeartbeatMessage(
    state: { key: string | null; at: number },
    key: string,
    message: string,
    now = monotonicNow(),
  ): void {
    if (args.shouldLogHeartbeat(state, key, now)) {
      args.debugLog(message);
    }
  }

  function trace(
    result: string,
    video: HTMLVideoElement,
    eventSource: LocalPlaybackEventSource,
    url: string | null,
    playState: PlaybackState["playState"],
  ) {
    if (!shouldLogBroadcastDetail(eventSource)) return;
    const text = formatBroadcastTrace({
      eventSource,
      currentVideoUrl: url,
      normalizedCurrentVideoUrl: args.normalizeUrl(url),
      playState,
      currentTime: video.currentTime,
      playbackRate: video.playbackRate,
    });
    args.debugLog(`Broadcast trace result=${result} ${text}`);
  }
  return { logHeartbeatMessage, trace };
}

export function shouldLogBroadcastDetail(
  eventSource: LocalPlaybackEventSource,
): boolean {
  return !(
    eventSource === "timeupdate" ||
    eventSource === "canplay" ||
    eventSource === "playing" ||
    eventSource === "seeked"
  );
}
