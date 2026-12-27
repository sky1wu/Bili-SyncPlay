import type { RoomState, SharedVideo } from "@bili-syncplay/protocol";
import type { SharedVideoToastPayload } from "../shared/messages";
import type { ContentRuntimeState } from "./runtime-state";
import {
  awaitingPlayback,
  needsInitialSnapshot,
  setRoomMembership,
} from "./playback-session";
import type { ToastCoordinatorState } from "./toast";
import {
  createToastPresenter,
  getRoomStateToastMessages,
  getSharedVideoToastMessage,
} from "./toast";

export interface RoomStateController {
  isCurrentPageShowingSharedVideo(state: RoomState): boolean;
  notifyRoomStateToasts(state: RoomState): void;
  maybeShowSharedVideoToast(
    toast: SharedVideoToastPayload | null | undefined,
    state: RoomState,
  ): void;
  handleSyncStatus(payload: {
    roomCode: string | null;
    connected: boolean;
    memberId: string | null;
    rttMs: number | null;
  }): void;
}

export function createRoomStateController(args: {
  runtimeState: ContentRuntimeState;
  toastState: ToastCoordinatorState;
  toastPresenter: ReturnType<typeof createToastPresenter>;
  getSharedVideo: () => SharedVideo | null;
  normalizeUrl: (url: string | undefined | null) => string | null;
  debugLog: (message: string) => void;
  resetPlaybackDelivery: () => void;
  resetPlaybackSyncState: (reason: string) => void;
  scheduleHydrationRetry: (delayMs?: number) => void;
  resetHydrationRetry: () => void;
}): RoomStateController {
  let lastWaitingRoomStateLogRoomCode: string | null = null;

  function isCurrentPageShowingSharedVideo(state: RoomState): boolean {
    const currentVideo = args.getSharedVideo();
    if (!currentVideo || !state.sharedVideo) {
      return false;
    }

    return (
      args.normalizeUrl(currentVideo.url) ===
      args.normalizeUrl(state.sharedVideo.url)
    );
  }

  function notifyRoomStateToasts(state: RoomState): void {
    // Monotonic: every timing decision downstream is an interval measured on
    // this machine, and none of them may move when a clock is adjusted.
    const now = performance.now();
    const plan = getRoomStateToastMessages({
      previousState: args.toastState.lastRoomState,
      nextState: state,
      localMemberId: args.runtimeState.localMemberId,
      pendingRoomStateHydration: awaitingPlayback(
        args.runtimeState.playbackPhase,
      ),
      isCurrentPageShowingSharedVideo: isCurrentPageShowingSharedVideo(state),
      now,
      elapsedSincePreviousStateMs:
        args.toastState.lastRoomStateAtMs === null
          ? 0
          : now - args.toastState.lastRoomStateAtMs,
      lastSeekToastByActor: args.toastState.lastSeekToastByActor,
    });
    args.toastState.lastRoomState = state;
    args.toastState.lastRoomStateAtMs = now;
    args.toastState.lastSeekToastByActor = plan.nextSeekToastByActor;
    for (const message of plan.messages) {
      args.toastPresenter.show(message);
    }
  }

  function maybeShowSharedVideoToast(
    toast: SharedVideoToastPayload | null | undefined,
    state: RoomState,
  ): void {
    const plan = getSharedVideoToastMessage({
      toast,
      state,
      localMemberId: args.runtimeState.localMemberId,
      lastSharedVideoToastKey: args.toastState.lastSharedVideoToastKey,
      normalizedToastUrl: args.normalizeUrl(toast?.videoUrl),
      normalizedSharedUrl: args.normalizeUrl(state.sharedVideo?.url),
      localAutoShareTargetUrl: args.runtimeState.pendingAutoShareTargetUrl,
    });
    args.toastState.lastSharedVideoToastKey = plan.nextSharedVideoToastKey;
    if (plan.message) {
      args.toastPresenter.show(plan.message);
    }
  }

  function handleSyncStatus(payload: {
    roomCode: string | null;
    connected: boolean;
    memberId: string | null;
    rttMs: number | null;
  }): void {
    if (!payload.connected) args.runtimeState.pendingPlaybackDrift = null;
    setRoomMembership(
      args.runtimeState,
      payload.roomCode,
      payload.connected ? payload.memberId : null,
      args,
    );
    args.runtimeState.rttMs = payload.rttMs;
    if (
      !payload.roomCode ||
      args.toastState.lastRoomState?.roomCode !== payload.roomCode
    )
      args.toastState.lastRoomState = null;
    if (!payload.roomCode) lastWaitingRoomStateLogRoomCode = null;

    if (
      payload.roomCode &&
      needsInitialSnapshot(args.runtimeState.playbackPhase)
    ) {
      if (lastWaitingRoomStateLogRoomCode !== payload.roomCode) {
        args.debugLog(`Waiting for initial room state of ${payload.roomCode}`);
        lastWaitingRoomStateLogRoomCode = payload.roomCode;
      }
      args.scheduleHydrationRetry(150);
    }
  }

  return {
    isCurrentPageShowingSharedVideo,
    notifyRoomStateToasts,
    maybeShowSharedVideoToast,
    handleSyncStatus,
  };
}
