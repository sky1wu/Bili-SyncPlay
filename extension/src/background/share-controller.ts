import {
  type ClientMessage,
  type ServerMessage,
  SHARE_RECEIPT_PROTOCOL_VERSION,
  parseBilibiliVideoRef,
  type PlaybackState,
  PROTOCOL_VERSION,
  type SharedVideo,
} from "@bili-syncplay/protocol";
import { executeFlushPendingShare } from "./room-manager";
import { localizeServerError, t } from "../shared/i18n";
import {
  createPendingLocalShareExpiry,
  getActivePendingLocalShareUrl,
  PENDING_LOCAL_SHARE_TIMEOUT_MS,
  preparePendingLocalShareCleanup,
  type RoomLifecycleAction,
} from "./room-state";
import type {
  ConnectionState,
  RoomSessionState,
  ShareState,
} from "./runtime-state";
import { isSocketWritable } from "./socket-manager";

export interface ActiveVideoPayloadResult {
  ok: boolean;
  payload: { video: SharedVideo; playback: PlaybackState | null } | null;
  tabId: number | null;
  error?: string;
}

type ShareReply = Extract<
  ServerMessage,
  { type: "video:share-result" | "error" }
>;
type ReadVideo = () => Promise<ActiveVideoPayloadResult>;
export type ShareVideoResult =
  | { ok: true; outcome?: "confirmed" | "sent" }
  | { ok: false; error: string; outcome?: "unconfirmed" };

export interface ShareController {
  getActiveVideoPayload(): Promise<ActiveVideoPayloadResult>;
  getVideoPayloadFromTab(
    tab: Pick<chrome.tabs.Tab, "id" | "url"> | null | undefined,
  ): Promise<ActiveVideoPayloadResult>;
  queueOrSendSharedVideo(
    payload: { video: SharedVideo; playback: PlaybackState | null },
    tabId: number | null,
    isAutoShare?: boolean,
  ): Promise<ShareVideoResult>;
  clearPendingLocalShare(reason: string): void;
  resetRoomLifecycleTransientState(
    action: RoomLifecycleAction,
    reason: string,
  ): void;
  expirePendingLocalShareIfNeeded(): void;
  requestManualShare(
    readVideo: ReadVideo,
    validate: (video: SharedVideo) => string | null,
  ): Promise<ShareVideoResult>;
  onRoomEstablished(serverProtocolVersion?: number): void;
  handleShareReply(message: ShareReply): boolean;
  confirmShareSnapshot(): void;
  /**
   * Whether an explicit local share is still awaiting server confirmation. Used
   * to stop a stale auto-share from overwriting a manual share the user just
   * made (which only sets a pending local share; `roomState.sharedVideo` still
   * holds the previous video until the server confirms).
   */
  hasActivePendingLocalShare(): boolean;
  /**
   * Whether a *manual* (non-auto-share) local share is still awaiting server
   * confirmation. The auto-share handler skips on this so it does not clobber a
   * deliberate user share, but it must keep advancing past its own in-flight
   * auto-share (which this returns false for).
   */
  hasActivePendingManualShare(): boolean;
  /**
   * The URL of the share still awaiting server confirmation (the pending
   * local-share marker), or null. This is the video this client last shared but
   * whose authoritative `room:state` has not arrived yet — i.e. our own share
   * still in flight. Used to tell a chained auto-share that the room simply has
   * not caught up to the previous share yet (retry) from one where the room has
   * genuinely moved on (skip).
   */
  getActivePendingLocalShareUrl(): string | null;
}

export function createShareController(args: {
  nextSeq: () => number;
  onShareSettled: (missedBootstrap: boolean) => void;
  connectionState: ConnectionState;
  roomSessionState: RoomSessionState;
  shareState: ShareState;
  log: (scope: "background", message: string) => void;
  sendToServer: (message: ClientMessage) => void;
  connect: () => Promise<void>;
  persistState: () => Promise<void>;
  notifyAll: () => void;
  rememberSharedSourceTab: (tabId?: number, videoUrl?: string | null) => void;
  getMonotonicNow?: () => number;
}): ShareController {
  // The pending-share deadline is an elapsed duration measured entirely on this
  // machine, so it must not move when the wall clock is stepped. It is never
  // persisted (see `persistBackgroundState`) and never leaves this worker, so a
  // clock whose origin resets with the service worker is safe here.
  const monotonicNow = () => args.getMonotonicNow?.() ?? performance.now();

  function clearPendingLocalShareTimer(): void {
    if (args.shareState.pendingLocalShareTimer !== null) {
      self.clearTimeout(args.shareState.pendingLocalShareTimer);
      args.shareState.pendingLocalShareTimer = null;
    }
  }

  async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    return tab ?? null;
  }

  async function getVideoPayloadFromTab(
    tab: Pick<chrome.tabs.Tab, "id" | "url"> | null | undefined,
  ): Promise<ActiveVideoPayloadResult> {
    if (!tab?.id) {
      return {
        ok: false,
        payload: null,
        tabId: null,
        error: t("popupErrorNoActiveTab"),
      };
    }

    if (!tab.url || !parseBilibiliVideoRef(tab.url)) {
      return {
        ok: false,
        payload: null,
        tabId: tab.id,
        error: t("popupErrorOpenBilibiliVideo"),
      };
    }

    try {
      const response = await chrome.tabs.sendMessage(tab.id, {
        type: "background:get-current-video",
      });
      if (!response?.ok || !response.payload?.video) {
        return {
          ok: false,
          payload: null,
          tabId: tab.id,
          error: t("popupErrorNoPlayableVideo"),
        };
      }
      return {
        ok: true,
        payload: response.payload,
        tabId: tab.id,
      };
    } catch {
      return {
        ok: false,
        payload: null,
        tabId: tab.id,
        error: t("popupErrorCannotAccessPage"),
      };
    }
  }

  async function getActiveVideoPayload(): Promise<ActiveVideoPayloadResult> {
    return getVideoPayloadFromTab(await getActiveTab());
  }

  const room = args.roomSessionState;
  const connection = args.connectionState;
  let nextRequestId = 0;
  let joinedGeneration: number | null = null;
  let supportsReceipts = false;
  // The pending marker owns one deadline, including tab lookup, connection
  // probes and room creation. No await in that work can hold the caller open.
  type ManualShare = {
    id: number;
    resolve: (result: ShareVideoResult) => void;
    phase: "pending" | "sent" | "snapshot";
    tabId: number | null;
  };
  let manual: ManualShare | null = null;

  function requestManualShare(
    readVideo: ReadVideo,
    validate: (video: SharedVideo) => string | null,
  ): Promise<ShareVideoResult> {
    replacePendingShare();
    connection.lastError = null;
    return new Promise((resolve) => {
      const attempt: ManualShare = {
        id: ++nextRequestId,
        resolve,
        phase: "pending",
        tabId: null,
      };
      manual = attempt;
      startDeadline();
      void readAndDispatch();
      async function readAndDispatch() {
        try {
          const response = await readVideo();
          expirePendingLocalShareIfNeeded();
          if (manual !== attempt) return;
          if (!response.ok || !response.payload) {
            failShare(response.error ?? t("popupErrorCannotReadCurrentVideo"));
            return;
          }
          const error = validate(response.payload.video);
          if (error) {
            failShare(error);
            return;
          }
          manual.tabId = response.tabId;
          await dispatchShare(response.payload, false);
        } catch {
          if (manual === attempt)
            failShare(t("pageShareInterrupted"), "unconfirmed");
        }
      }
    });
  }

  function replacePendingShare() {
    clearPendingLocalShare("superseded", {
      ok: false,
      error: t("pageShareReplaced"),
      outcome: "unconfirmed",
    });
  }

  function failShare(error: string, outcome?: "unconfirmed"): void {
    // A queued share can suppress the rejoin bootstrap snapshot. On
    // rejection there may never be another broadcast in an idle room.
    const missedBootstrap =
      manual?.phase === "sent" &&
      args.shareState.pendingLocalShareGeneration ===
        connection.socketGeneration &&
      room.awaitingFreshRoomState;
    connection.lastError = error;
    if (!room.roomCode && !room.pendingJoinRoomCode)
      room.awaitingFreshRoomState = false;
    settlePendingLocalShare(
      "share failed",
      {
        ok: false,
        error,
        ...(outcome ? { outcome } : {}),
      },
      missedBootstrap,
    );
    args.notifyAll();
  }

  // Auto-share only needs local dispatch status. Its retry/advance policy is
  // independent of a page button waiting for a particular write.
  async function queueOrSendSharedVideo(
    payload: { video: SharedVideo; playback: PlaybackState | null },
    tabId: number | null,
    isAutoShare = false,
  ): Promise<ShareVideoResult> {
    replacePendingShare();
    args.rememberSharedSourceTab(tabId ?? undefined, payload.video.url);
    return dispatchShare(payload, isAutoShare);
  }

  async function dispatchShare(
    payload: { video: SharedVideo; playback: PlaybackState | null },
    isAutoShare: boolean,
  ): Promise<ShareVideoResult> {
    const { video } = payload;
    const writable =
      connection.connected && isSocketWritable(connection.socket);
    // The socket may have opened but still be waiting for room:joined. A
    // queued replacement must only be sent once, with the new member token.
    const ready =
      writable &&
      room.roomCode &&
      (!room.awaitingFreshRoomState ||
        joinedGeneration === connection.socketGeneration);
    if (ready && !room.memberToken) {
      const error = t("popupErrorMemberTokenMissing");
      if (manual) failShare(error);
      else connection.lastError = error;
      return { ok: false, error };
    }

    if (!manual) startDeadline();
    args.shareState.pendingLocalShareGeneration = connection.socketGeneration;
    args.shareState.pendingLocalShareIsAutoShare = isAutoShare;
    args.shareState.pendingLocalShareUrl = video.url;
    room.pendingSharedVideo = video;
    // Assign once, before choosing direct send or reconnect. A re-flush must
    // replay this same operation. Without a player, carry the server's usual
    // paused-at-zero default explicitly so the share still has an identity.
    room.pendingSharedPlayback = {
      ...(payload.playback ?? {
        url: video.url,
        currentTime: 0,
        playState: "paused",
        playbackRate: 1,
        updatedAt: Date.now(),
      }),
      serverTime: 0,
      actorId: room.memberId ?? payload.playback?.actorId ?? "local",
      seq: args.nextSeq(),
    };
    if (ready) {
      flush();
    } else if (
      room.roomCode ||
      room.pendingJoinRoomCode ||
      (writable && room.awaitingFreshRoomState)
    ) {
      if (!writable) await args.connect();
    } else {
      const owner = manual;
      const stillQueued = () => {
        expirePendingLocalShareIfNeeded();
        return (
          manual === owner &&
          room.pendingSharedVideo === video &&
          !room.roomCode
        );
      };
      room.joinToken = null;
      room.memberToken = null;
      room.memberId = null;
      room.roomState = null;
      args.shareState.pendingShareToast = null;
      await args.persistState();
      if (!stillQueued()) return { ok: true };
      await args.connect();
      if (!stillQueued()) return { ok: true };
      if (connection.connected && isSocketWritable(connection.socket)) {
        // A replacement share can use the same pending creation. Creating a
        // second room would send the replacement to the first room, then move
        // the client into an empty second room.
        room.awaitingFreshRoomState = true;
        room.pendingCreateRoom = false;
        args.sendToServer({
          type: "room:create",
          payload: {
            displayName: room.displayName ?? undefined,
            protocolVersion: PROTOCOL_VERSION,
          },
        });
      } else {
        room.pendingCreateRoom = true;
      }
    }
    return { ok: true };
  }

  function onRoomEstablished(serverProtocolVersion = 1): void {
    joinedGeneration = connection.socketGeneration;
    supportsReceipts = serverProtocolVersion >= SHARE_RECEIPT_PROTOCOL_VERSION;
    flush();
  }

  function flush(): void {
    expirePendingLocalShareIfNeeded();
    const attempt = manual;
    const shareRequestId =
      supportsReceipts && joinedGeneration === connection.socketGeneration
        ? attempt?.id
        : undefined;
    try {
      const sent = executeFlushPendingShare({
        roomSessionState: room,
        connectionState: connection,
        shareState: args.shareState,
        sendToServer: args.sendToServer,
        shareRequestId,
      });
      if (!sent || !attempt) return;
      attempt.phase = "sent";
      if (shareRequestId === undefined) {
        // A legacy server will never return a receipt. Keep its URL marker
        // for room synchronization, but release the button immediately.
        completeManualShare(attempt, "sent");
      }
    } catch {
      failShare(t("pageShareInterrupted"), "unconfirmed");
    }
  }

  function handleShareReply(message: ShareReply): boolean {
    expirePendingLocalShareIfNeeded();
    const id = message.payload.shareRequestId;
    if (id === undefined) {
      // While queued for create/rejoin, a failed handshake prevents dispatch.
      if (
        message.type === "error" &&
        room.pendingSharedVideo &&
        manual &&
        connection.connected
      ) {
        failShare(
          localizeServerError(message.payload.code, message.payload.message),
        );
      }
      return false;
    }
    // Consume stale errors too. They must not clear a newer member token,
    // overwrite the popup, or resolve the next caller.
    if (
      !manual ||
      manual.phase === "pending" ||
      id !== manual.id ||
      args.shareState.pendingLocalShareGeneration !==
        connection.socketGeneration
    )
      return true;
    if (message.type === "error") {
      failShare(
        message.payload.code === "rate_limited"
          ? t("serverErrorRateLimited")
          : localizeServerError(message.payload.code, message.payload.message),
      );
      return false;
    }
    if (!message.payload.accepted) {
      failShare(t("pageShareDuplicate"));
    } else {
      completeManualShare(manual, "confirmed");
    }
    return true;
  }

  // The receipt settles the button. Chained autoplay still needs the marker
  // while the local room snapshot is behind that write. Neither a snapshot
  // nor an expired marker can manufacture a successful receipt.
  function completeManualShare(
    attempt: ManualShare,
    outcome: "sent" | "confirmed",
  ): void {
    args.rememberSharedSourceTab(
      attempt.tabId ?? undefined,
      args.shareState.pendingLocalShareUrl,
    );
    manual = null;
    attempt.resolve({ ok: true, outcome });
    if (attempt.phase === "snapshot")
      settlePendingLocalShare("share snapshot already received");
    args.notifyAll();
  }

  function confirmShareSnapshot(): void {
    if (room.pendingSharedVideo) return;
    if (manual) {
      if (manual.phase === "sent") manual.phase = "snapshot";
      return;
    }
    settlePendingLocalShare("share snapshot received");
  }

  function resetRoomLifecycleTransientState(
    _action: RoomLifecycleAction,
    reason: string,
  ): void {
    joinedGeneration = null;
    supportsReceipts = false;
    clearPendingLocalShare(reason);
    args.shareState.pendingShareToast = null;
  }

  // A replacement inherits any suppressed snapshot. A teardown discards it.
  // Only a settled share releases the read into the same live membership.
  function settlePendingLocalShare(
    reason: string,
    result?: ShareVideoResult,
    missedBootstrap = false,
  ) {
    clearPendingLocalShare(reason, result);
    args.onShareSettled(missedBootstrap);
  }

  function clearPendingLocalShare(
    reason: string,
    result: ShareVideoResult = {
      ok: false,
      error: t("pageShareInterrupted"),
      outcome: "unconfirmed",
    },
  ): void {
    manual?.resolve(result);
    manual = null;
    if (room.pendingSharedVideo && !room.roomCode) {
      room.pendingCreateRoom = false;
    }
    room.pendingSharedVideo = null;
    room.pendingSharedPlayback = null;
    // The marker is being torn down (confirmed, timed out, disconnect, etc.), so
    // it no longer has an owning connection and is no longer an auto-share.
    args.shareState.pendingLocalShareGeneration = null;
    args.shareState.pendingLocalShareIsAutoShare = false;
    const cleanup = preparePendingLocalShareCleanup({
      pendingLocalShareUrl: args.shareState.pendingLocalShareUrl,
      pendingLocalShareExpiresAt: args.shareState.pendingLocalShareExpiresAt,
      pendingLocalShareTimer: args.shareState.pendingLocalShareTimer,
    });
    if (!cleanup.hadPendingLocalShare) {
      return;
    }
    if (cleanup.shouldCancelTimer) {
      clearPendingLocalShareTimer();
    }
    args.log("background", `Cleared pending local share (${reason})`);
    ({
      pendingLocalShareUrl: args.shareState.pendingLocalShareUrl,
      pendingLocalShareExpiresAt: args.shareState.pendingLocalShareExpiresAt,
      pendingLocalShareTimer: args.shareState.pendingLocalShareTimer,
    } = cleanup.nextState);
  }

  function readActivePendingLocalShareUrl(): string | null {
    return getActivePendingLocalShareUrl({
      pendingLocalShareUrl: args.shareState.pendingLocalShareUrl,
      pendingLocalShareExpiresAt: args.shareState.pendingLocalShareExpiresAt,
      now: monotonicNow(),
    });
  }

  function hasActivePendingLocalShare(): boolean {
    return readActivePendingLocalShareUrl() !== null;
  }

  function hasActivePendingManualShare(): boolean {
    expirePendingLocalShareIfNeeded();
    return (
      manual !== null ||
      (readActivePendingLocalShareUrl() !== null &&
        !args.shareState.pendingLocalShareIsAutoShare)
    );
  }

  function expirePendingLocalShareIfNeeded(): void {
    const deadline = args.shareState.pendingLocalShareExpiresAt;
    if (deadline !== null && monotonicNow() >= deadline) {
      if (manual) failShare(t("pageShareTimeout"), "unconfirmed");
      else {
        settlePendingLocalShare("share confirmation timed out");
        args.notifyAll();
      }
    }
  }

  function startDeadline(): void {
    const deadline = createPendingLocalShareExpiry(monotonicNow());
    args.shareState.pendingLocalShareExpiresAt = deadline;
    function expire() {
      if (args.shareState.pendingLocalShareExpiresAt !== deadline) return;
      const remaining = deadline - monotonicNow();
      if (remaining > 0) {
        args.shareState.pendingLocalShareTimer = self.setTimeout(
          expire,
          Math.ceil(remaining),
        );
        return;
      }
      expirePendingLocalShareIfNeeded();
    }
    args.shareState.pendingLocalShareTimer = self.setTimeout(
      expire,
      PENDING_LOCAL_SHARE_TIMEOUT_MS,
    );
  }

  return {
    getActiveVideoPayload,
    getVideoPayloadFromTab,
    queueOrSendSharedVideo,
    clearPendingLocalShare,
    resetRoomLifecycleTransientState,
    expirePendingLocalShareIfNeeded,
    requestManualShare,
    onRoomEstablished,
    handleShareReply,
    confirmShareSnapshot,
    hasActivePendingLocalShare,
    hasActivePendingManualShare,
    getActivePendingLocalShareUrl: readActivePendingLocalShareUrl,
  };
}
