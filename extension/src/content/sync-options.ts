import type {
  PlaybackState,
  RoomState,
  SharedVideo,
} from "@bili-syncplay/protocol";
import type {
  PlaybackUpdateAck,
  RoomStateHydrationResponse,
  SharedVideoToastPayload,
} from "../shared/messages";
import type { ContentRuntimeState } from "./runtime-state";
export interface SyncOptions {
  runtimeState: ContentRuntimeState;
  lastAppliedVersionByActor: Map<string, { serverTime: number; seq: number }>;
  broadcastLogState: { key: string | null; at: number };
  ignoredSelfPlaybackLogState: { key: string | null; at: number };
  localIntentGuardMs: number;
  pauseHoldMs: number;
  initialRoomStatePauseHoldMs: number;
  remoteEchoSuppressionMs: number;
  remotePlayTransitionGuardMs: number;
  remoteFollowPlayingWindowMs: number;
  programmaticApplyWindowMs: number;
  userGestureGraceMs: number;
  /**
   * Window during which a buffer-induced pause is broadcast as `buffering`
   * instead of `paused`. After this elapses the binding layer re-broadcasts
   * as `paused`.
   */
  bufferPauseUpgradeMs: number;
  /**
   * Delay before applying a remote `paused` room state, to absorb the
   * "pause→play within ~1s" flicker emitted by peers experiencing buffer
   * stalls. Set to 0 to disable.
   */
  remotePauseDebounceMs: number;
  /**
   * Window within which an otherwise identical `playback:update` is treated as
   * a duplicate of the previous one and dropped.
   */
  duplicateBroadcastWindowMs: number;
  nextSeq: () => Promise<number | null>;
  markBroadcastAt: (at: number) => void;
  /**
   * Monotonic time source. Every timestamp this controller stores and every
   * window it compares is an interval measured on this machine, so none of them
   * may move when the wall clock is stepped. The wall clock is only correct for
   * the wire field `PlaybackState.updatedAt`, which is produced elsewhere.
   */
  getMonotonicNow?: () => number;
  debugLog: (message: string) => void;
  shouldLogHeartbeat: (
    state: { key: string | null; at: number },
    key: string,
    now?: number,
  ) => boolean;
  /**
   * 发 `content:playback-update` 并等回执。两个回调分开声明,是因为它们的响应
   * 形状不同 —— 合成一个"所有消息共用一种响应"的契约会让任一方的桩都失去约束。
   */
  sendPlaybackUpdate: (
    payload: PlaybackState,
  ) => Promise<PlaybackUpdateAck | null>;
  /** 转交给 room-state-apply-controller,见其同名参数。 */
  requestRoomStateHydration: () => Promise<RoomStateHydrationResponse | null>;
  getVideoElement: () => HTMLVideoElement | null;
  getCurrentPlaybackVideo: () => Promise<SharedVideo | null>;
  getSharedVideo: () => SharedVideo | null;
  normalizeUrl: (url: string | undefined | null) => string | null;
  notifyRoomStateToasts: (state: RoomState) => void;
  maybeShowSharedVideoToast: (
    toast: SharedVideoToastPayload | null | undefined,
    state: RoomState,
  ) => void;
}
