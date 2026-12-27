import type {
  RoomMember,
  RoomState,
  ServerMessage,
  ClientMessage,
} from "@bili-syncplay/protocol";
import type { RoomRefreshController } from "./room-refresh-controller";
import type { ShareController } from "./share-controller";
import { PROTOCOL_VERSION } from "@bili-syncplay/protocol";
import type { BackgroundToContentMessage } from "../shared/messages";
import {
  decideIncomingRoomState,
  isSharedVideoChange,
  type RoomLifecycleAction,
} from "./room-state";
import type {
  ConnectionState,
  RoomSessionState,
  ShareState,
} from "./runtime-state";
import {
  createPendingShareToast as createRoomPendingShareToast,
  getPendingShareToastFor as getRoomPendingShareToastFor,
} from "./room-manager";
import { localizeServerError, t } from "../shared/i18n";
import { resolvePlaybackAnchorAtMs } from "./clock-sync";

// The popup deadline includes persistence and connection probes. A stored
// rejoin waits only for the server reply, with no popup caller to release.
const JOIN_TIMEOUT_MS = 3000;
const REJOIN_TIMEOUT_MS = 10_000;
type PendingMemberDelta = {
  type: "joined" | "left";
  roomCode: string;
  member: RoomMember;
};

// Driven by incoming playback, so idle rooms never poll.
const FULL_REFRESH_INTERVAL_MS = 60_000;
const DEFAULT_BOOTSTRAP_ROOM_STATE_TIMEOUT_MS = 5_000;

export interface RoomSessionController {
  sendJoinRequest(targetRoomCode: string, targetJoinToken: string): void;
  onSocketClosed(): void;
  handleServerMessage(message: ServerMessage): Promise<void>;
  clearCurrentRoomContext(
    reason: string,
    errorMessage?: string | null,
  ): Promise<void>;
  requestCreateRoom(): Promise<void>;
  requestJoinRoom(roomCode: string, joinToken: string): Promise<void>;
  requestLeaveRoom(): Promise<void>;
}

export function createRoomSessionController(args: {
  connectionState: ConnectionState;
  roomRefresh: RoomRefreshController;
  roomSessionState: RoomSessionState;
  shareState: ShareState;
  log: (
    scope: "background" | "popup" | "content" | "server",
    message: string,
  ) => void;
  notifyAll: () => void;
  persistState: () => Promise<void>;
  sendToServer: (message: ClientMessage) => void;
  connect: () => Promise<void>;
  disconnectSocket: () => void;
  retryConnection: () => void;
  canReuseSocketForJoin: () => boolean;
  resetReconnectState: () => void;
  resetRoomLifecycleTransientState: (
    action: RoomLifecycleAction,
    reason: string,
  ) => void;
  onRoomEstablished: ShareController["onRoomEstablished"];
  handleShareReply: ShareController["handleShareReply"];
  ensureSharedVideoOpen: (state: RoomState) => Promise<void>;
  notifyContentScripts: (message: BackgroundToContentMessage) => Promise<void>;
  compensateRoomState: (state: RoomState, anchorAtMs?: number) => RoomState;
  markPlaybackArrival: (
    playback: RoomState["playback"],
    atMs: number,
    roomCode: string,
    relayAnchorMs?: number,
  ) => void;
  confirmShareSnapshot: () => void;
  expirePendingLocalShareIfNeeded: () => void;
  /**
   * Asked of the share controller rather than re-derived here: the marker's
   * deadline lives on a monotonic clock owned by that controller, and a second
   * copy of the comparison would be a second clock read that nothing keeps in
   * the same domain.
   */
  getActivePendingLocalShareUrl: () => string | null;
  normalizeUrl: (url: string | undefined | null) => string | null;
  logServerError: (code: string, message: string) => void;
  shareToastTtlMs: number;
  /**
   * Monotonic time source, shared with the clock controller: it stamps when a
   * `room:state` arrived so that neither the work before applying it nor the age
   * it already had on arrival is credited to nobody. See
   * `ClockController.compensateRoomState`.
   */
  getMonotonicNow?: () => number;
  bootstrapRoomStateTimeoutMs?: number;
}): RoomSessionController {
  // Both join paths own a deadline. Only a popup request has a caller to
  // resolve. A stored session keeps its credentials across failed attempts.
  let pendingJoin: {
    timer: ReturnType<typeof globalThis.setTimeout>;
    resolve?: () => void;
  } | null = null;
  // A new room action invalidates any earlier persistence/probe continuation.
  let roomAction = 0;
  let pendingMemberDeltas: PendingMemberDelta[] = [];
  let waitingForBootstrapRoomState = false;
  let bootstrapRoomStateGeneration = 0;
  let bootstrapRoomStateTimer: ReturnType<typeof globalThis.setTimeout> | null =
    null;
  const bootstrapRoomStateTimeoutMs =
    args.bootstrapRoomStateTimeoutMs ?? DEFAULT_BOOTSTRAP_ROOM_STATE_TIMEOUT_MS;
  const monotonicNow = () => args.getMonotonicNow?.() ?? performance.now();

  // Highest revision observed in this session, including deltas that cannot
  // yet be applied. A full read can be overtaken while loading membership.
  let roomVersion: number | undefined;
  let lastFullAt = 0;

  function clearPendingMemberDeltas(): void {
    pendingMemberDeltas = [];
  }

  function clearPendingMemberDeltasForRoom(roomCode: string): void {
    pendingMemberDeltas = pendingMemberDeltas.filter(
      (delta) => delta.roomCode !== roomCode,
    );
  }

  function clearPendingMemberDeltasExceptRoom(roomCode: string): void {
    pendingMemberDeltas = pendingMemberDeltas.filter(
      (delta) => delta.roomCode === roomCode,
    );
  }

  function queueMemberDelta(delta: PendingMemberDelta): void {
    pendingMemberDeltas.push(delta);
  }

  function hasPendingMemberDeltasForRoom(roomCode: string): boolean {
    return pendingMemberDeltas.some((delta) => delta.roomCode === roomCode);
  }

  function applyMemberDelta(
    currentState: RoomState,
    delta: PendingMemberDelta,
  ): RoomState {
    if (currentState.roomCode !== delta.roomCode) {
      return currentState;
    }

    if (delta.type === "left") {
      return {
        ...currentState,
        members: currentState.members.filter(
          (candidate) => candidate.id !== delta.member.id,
        ),
      };
    }

    const existingMemberIndex = currentState.members.findIndex(
      (candidate) => candidate.id === delta.member.id,
    );
    const members =
      existingMemberIndex === -1
        ? [...currentState.members, delta.member]
        : currentState.members.map((candidate, index) =>
            index === existingMemberIndex ? delta.member : candidate,
          );
    return {
      ...currentState,
      members,
    };
  }

  function consumePendingMemberDeltas(nextState: RoomState): RoomState {
    let resolvedState = nextState;
    const remainingDeltas: PendingMemberDelta[] = [];
    for (const delta of pendingMemberDeltas) {
      if (delta.roomCode === nextState.roomCode) {
        resolvedState = applyMemberDelta(resolvedState, delta);
      } else {
        remainingDeltas.push(delta);
      }
    }
    pendingMemberDeltas = remainingDeltas;
    return resolvedState;
  }

  function isAwaitingRoomBootstrapFor(roomCode: string): boolean {
    if (
      waitingForBootstrapRoomState &&
      args.roomSessionState.roomCode === roomCode
    ) {
      return true;
    }
    if (!args.roomSessionState.pendingJoinRequestSent) {
      return false;
    }
    return (
      args.roomSessionState.roomCode === roomCode ||
      args.roomSessionState.pendingJoinRoomCode === roomCode
    );
  }

  function stopWaitingForBootstrapRoomState(resetBaseline = true): void {
    if (resetBaseline) {
      args.roomRefresh.cancel();
      roomVersion = undefined;
      lastFullAt = 0;
    }
    waitingForBootstrapRoomState = false;
    args.roomSessionState.awaitingFreshRoomState = false;
    bootstrapRoomStateGeneration += 1;
    if (bootstrapRoomStateTimer !== null) {
      globalThis.clearTimeout(bootstrapRoomStateTimer);
      bootstrapRoomStateTimer = null;
    }
  }

  // A CLOSING socket can be replaced before it dispatches close. The new
  // generation already owns delivery, even while it is still CONNECTING.
  function captureDeliveryGuard(): () => boolean {
    const generation = bootstrapRoomStateGeneration;
    const { socketGeneration } = args.connectionState;
    return () =>
      generation === bootstrapRoomStateGeneration &&
      socketGeneration === args.connectionState.socketGeneration;
  }

  async function expireBootstrapRoomStateWait(
    isCurrent: () => boolean,
  ): Promise<void> {
    if (!waitingForBootstrapRoomState || !isCurrent()) return;

    waitingForBootstrapRoomState = false;
    // Deliberately do NOT clear `awaitingFreshRoomState` here: this timeout only
    // bounds how long queued member deltas wait, not the authoritative room
    // state. If `room:state` is simply slow, releasing the guard would let a
    // deferred auto-share send against the pre-disconnect room snapshot/member
    // token and clobber whatever the room advanced to. Keep deferring until a
    // real `room:state` (or room teardown) lands.
    bootstrapRoomStateTimer = null;
    const roomCode = args.roomSessionState.roomCode;
    if (!roomCode) {
      clearPendingMemberDeltas();
      return;
    }
    if (!hasPendingMemberDeltasForRoom(roomCode)) {
      return;
    }

    const currentState = args.roomSessionState.roomState;
    if (!currentState || currentState.roomCode !== roomCode) {
      clearPendingMemberDeltasForRoom(roomCode);
      args.log(
        "background",
        `Dropped member deltas after bootstrap room state timeout for ${roomCode}`,
      );
      return;
    }

    // Keep the membership changes in the cache. They cannot establish
    // whether the cached video and playback are still current.
    args.log(
      "background",
      `Applied queued member deltas after bootstrap room state timeout for ${roomCode}`,
    );
    await applyRoomMemberState(consumePendingMemberDeltas(currentState));
  }

  function startWaitingForBootstrapRoomState(): void {
    stopWaitingForBootstrapRoomState();
    waitingForBootstrapRoomState = true;
    args.roomRefresh.awaitBootstrap();
    args.roomSessionState.awaitingFreshRoomState = true;
    bootstrapRoomStateGeneration += 1;
    const isCurrent = captureDeliveryGuard();
    bootstrapRoomStateTimer = globalThis.setTimeout(() => {
      void expireBootstrapRoomStateWait(isCurrent);
    }, bootstrapRoomStateTimeoutMs);
    const timerControls = bootstrapRoomStateTimer as {
      unref?: () => void;
    } | null;
    timerControls?.unref?.();
  }

  function syncProfileAfterRoomEstablished(): void {
    if (
      !args.connectionState.connected ||
      !args.roomSessionState.memberToken ||
      !args.roomSessionState.displayName
    ) {
      return;
    }

    args.sendToServer({
      type: "profile:update",
      payload: {
        memberToken: args.roomSessionState.memberToken,
        displayName: args.roomSessionState.displayName,
      },
    });
  }

  function startJoin(resolve?: () => void): void {
    const { socketGeneration } = args.connectionState;
    const timer = globalThis.setTimeout(
      () => {
        if (pendingJoin?.timer !== timer) return;
        if (resolve) {
          args.disconnectSocket();
          failJoin(t("joinTimeout"));
        } else if (args.connectionState.socketGeneration === socketGeneration) {
          retryRejoin(t("rejoinTimeout"));
        }
      },
      resolve ? JOIN_TIMEOUT_MS : REJOIN_TIMEOUT_MS,
    );
    pendingJoin = { timer, resolve };
  }

  function sendJoinRequest(
    targetRoomCode: string,
    targetJoinToken: string,
  ): void {
    if (!pendingJoin?.resolve) {
      // A replacement socket can open before the old one's close event.
      resetRoomHandshake();
      startJoin();
    }
    args.roomSessionState.awaitingFreshRoomState = true;
    args.roomSessionState.pendingJoinRequestSent = true;
    args.sendToServer({
      type: "room:join",
      payload: {
        roomCode: targetRoomCode,
        joinToken: targetJoinToken,
        ...(args.roomSessionState.memberToken
          ? { memberToken: args.roomSessionState.memberToken }
          : {}),
        displayName: args.roomSessionState.displayName ?? undefined,
        protocolVersion: PROTOCOL_VERSION,
      },
    });
  }

  function finishJoin(): void {
    args.roomSessionState.pendingJoinRoomCode = null;
    args.roomSessionState.pendingJoinToken = null;
    args.roomSessionState.pendingJoinRequestSent = false;
    if (pendingJoin) {
      globalThis.clearTimeout(pendingJoin.timer);
      pendingJoin.resolve?.();
    }
    pendingJoin = null;
  }

  function resetRoomHandshake(): void {
    finishJoin();
    clearPendingMemberDeltas();
    stopWaitingForBootstrapRoomState();
  }

  function retryRejoin(error: string): void {
    args.connectionState.lastError = error;
    // Retire the unconfirmed connection before releasing its join guard.
    // Its eventual close / late replies must not own the next attempt.
    args.retryConnection();
    resetRoomHandshake();
    args.notifyAll();
  }

  function failJoin(error: string): void {
    args.log(
      "background",
      `Join failed for room ${args.roomSessionState.pendingJoinRoomCode}`,
    );
    args.connectionState.lastError = error;
    args.resetRoomLifecycleTransientState("join-room", "join failed");
    resetRoomHandshake();
    args.notifyAll();
  }

  function onSocketClosed(): void {
    // A stored room rejoins on the next socket. Only a popup join has a
    // caller and no stored credentials with which to reconnect.
    if (pendingJoin?.resolve) {
      failJoin(
        args.connectionState.lastError ?? t("connectionServerUnreachable"),
      );
    } else {
      resetRoomHandshake();
    }
  }

  async function handleServerMessage(message: ServerMessage): Promise<void> {
    // Stamped before anything can await: everything between the socket event and
    // here is synchronous, so this is when the message reached us.
    const receivedAtMs = monotonicNow();
    switch (message.type) {
      case "room:created":
        if (pendingJoin) return;
        clearPendingMemberDeltas();
        finishJoin();
        args.roomSessionState.roomCode = message.payload.roomCode;
        args.roomSessionState.joinToken = message.payload.joinToken;
        args.roomSessionState.memberToken = message.payload.memberToken;
        args.roomSessionState.memberId = message.payload.memberId;
        args.connectionState.lastError = null;
        startWaitingForBootstrapRoomState();
        syncProfileAfterRoomEstablished();
        args.onRoomEstablished(message.payload.serverProtocolVersion);
        await args.persistState();
        args.notifyAll();
        return;
      case "room:joined":
        if (
          message.payload.roomCode !==
            (args.roomSessionState.pendingJoinRoomCode ??
              args.roomSessionState.roomCode) ||
          !args.roomSessionState.pendingJoinRequestSent
        )
          return;
        clearPendingMemberDeltasExceptRoom(message.payload.roomCode);
        args.roomSessionState.roomCode = message.payload.roomCode;
        args.roomSessionState.joinToken =
          args.roomSessionState.pendingJoinToken ??
          args.roomSessionState.joinToken;
        args.roomSessionState.memberToken = message.payload.memberToken;
        args.roomSessionState.memberId = message.payload.memberId;
        args.connectionState.lastError = null;
        args.resetReconnectState();
        finishJoin();
        startWaitingForBootstrapRoomState();
        syncProfileAfterRoomEstablished();
        args.onRoomEstablished(message.payload.serverProtocolVersion);
        await args.persistState();
        args.notifyAll();
        return;
      case "room:playback-updated":
      case "room:state": {
        // Only room:joined establishes the requested membership and token.
        if (pendingJoin) return;
        const {
          roomCode,
          playback,
          playbackAgeMs,
          relayElapsedMs,
          roomVersion: version,
        } = message.payload;
        // A delayed read can cross a room change on the same socket.
        // Only the active room's snapshot can settle its refresh.
        if (roomCode !== args.roomSessionState.roomCode) return;
        let state: RoomState;
        const current = args.roomSessionState.roomState;
        if (message.type === "room:playback-updated") {
          const { roomVersion: revision } = message.payload;
          if (roomVersion !== undefined && revision <= roomVersion) return;
          const sharedUrl = args.normalizeUrl(current?.sharedVideo?.url);
          if (
            !current ||
            current.roomCode !== roomCode ||
            args.roomSessionState.awaitingFreshRoomState ||
            isAwaitingRoomBootstrapFor(roomCode) ||
            !sharedUrl ||
            sharedUrl !== args.normalizeUrl(playback.url)
          ) {
            roomVersion = revision;
            args.roomRefresh.requestRepair();
            return;
          }
          // A dropped share of the same URL or a profile update is invisible
          // in a playback frame. Refresh on gaps and periodically for roster loss.
          if (
            (roomVersion !== undefined && revision > roomVersion + 1) ||
            receivedAtMs - lastFullAt >= FULL_REFRESH_INTERVAL_MS
          ) {
            args.roomRefresh.requestRepair();
          }
          state = { ...current, playback };
        } else {
          const { sharedVideo, members } = message.payload;
          // A full read can finish after a newer delta. Equal revisions still
          // carry authoritative membership and share ownership.
          if (
            roomVersion !== undefined &&
            (version === undefined || version < roomVersion)
          ) {
            args.roomRefresh.receiveFullState("discarded");
            args.roomRefresh.requestRepair();
            return;
          }
          state = { roomCode, sharedVideo, members, playback };
        }
        await handleRoomStateMessage(
          state,
          {
            version,
            receivedAtMs,
            delta: message.type === "room:playback-updated",
          },
          resolvePlaybackAnchorAtMs(receivedAtMs, playbackAgeMs),
          relayElapsedMs === undefined
            ? undefined
            : resolvePlaybackAnchorAtMs(relayElapsedMs, playbackAgeMs),
        );
        return;
      }
      case "room:member-joined":
        await handleRoomMemberJoined(
          message.payload.roomCode,
          message.payload.member,
        );
        return;
      case "room:member-left":
        await handleRoomMemberLeft(
          message.payload.roomCode,
          message.payload.member,
        );
        return;
      case "video:share-result":
        args.handleShareReply(message);
        return;
      case "error": {
        args.logServerError(message.payload.code, message.payload.message);
        // A tagged error belongs to a share, never to a newer join. An
        // untagged rejoin rejection can also fail a queued manual share.
        const tagged = message.payload.shareRequestId !== undefined;
        if ((tagged || !pendingJoin?.resolve) && args.handleShareReply(message))
          return;
        if (pendingJoin && tagged) return;
        // A manual join sends no member credentials. Errors requiring a
        // membership, or arriving before the send, cannot reject it.
        if (
          pendingJoin?.resolve &&
          (!args.roomSessionState.pendingJoinRequestSent ||
            message.payload.code === "not_in_room" ||
            message.payload.code === "member_token_invalid")
        )
          return;
        const error = localizeServerError(
          message.payload.code,
          message.payload.message,
        );
        if (pendingJoin?.resolve) {
          failJoin(error);
          return;
        }
        args.connectionState.lastError = error;
        if (
          args.roomSessionState.roomCode &&
          (message.payload.code === "room_not_found" ||
            message.payload.code === "join_token_invalid" ||
            message.payload.code === "unsupported_protocol_version")
        ) {
          if (pendingJoin) args.disconnectSocket();
          await clearCurrentRoomContext(
            `server rejected stored room context: ${message.payload.code}`,
            args.connectionState.lastError,
          );
          return;
        }
        const invalidMember = message.payload.code === "member_token_invalid";
        if (invalidMember) args.roomSessionState.memberToken = null;
        if (pendingJoin) retryRejoin(error);
        else args.notifyAll();
        if (invalidMember) await args.persistState();
        return;
      }
      case "sync:pong":
        return;
    }
  }

  async function applyRoomMemberState(nextState: RoomState): Promise<void> {
    const isCurrent = captureDeliveryGuard();
    const cacheOnly = args.roomSessionState.awaitingFreshRoomState;
    args.roomSessionState.roomState = nextState;
    args.roomSessionState.roomCode = nextState.roomCode;
    if (!cacheOnly) args.connectionState.lastError = null;

    await args.persistState();

    // Same hazard as `handleRoomStateMessage`: handlers do not serialize, so a
    // newer state can take over while this one awaits. This one carries the *older*
    // playback snapshot, and the content script's staleness check is per actor, so
    // pushing it would move playback backwards for real rather than being ignored.
    // The newer state carries the server's own member list, so nothing is lost by
    // dropping this delta — its join/leave toast comes from the content script
    // diffing that state.
    if (!isCurrent() || args.roomSessionState.roomState !== nextState) {
      // A late timeout write must not leave the old cache on disk over a
      // fresh snapshot or a room teardown.
      if (cacheOnly) await args.persistState();
      args.log(
        "background",
        `Dropped superseded member state for ${nextState.roomCode}`,
      );
      return;
    }

    if (cacheOnly) return;

    // No arrival stamp: a member delta carries the playback snapshot we already
    // have, and its anchor was established when that snapshot arrived at ingress.
    const compensatedRoomState = args.compensateRoomState(nextState);
    await args.notifyContentScripts({
      type: "background:apply-room-state",
      payload: compensatedRoomState,
      shareToast: null,
    });
    args.notifyAll();
  }

  async function handleRoomMemberJoined(
    roomCode: string,
    member: RoomMember,
  ): Promise<void> {
    const currentState = args.roomSessionState.roomState;
    if (isAwaitingRoomBootstrapFor(roomCode)) {
      queueMemberDelta({ type: "joined", roomCode, member });
      return;
    }
    if (!currentState || currentState.roomCode !== roomCode) {
      return;
    }

    await applyRoomMemberState(
      applyMemberDelta(currentState, { type: "joined", roomCode, member }),
    );
  }

  async function handleRoomMemberLeft(
    roomCode: string,
    member: RoomMember,
  ): Promise<void> {
    const currentState = args.roomSessionState.roomState;
    if (isAwaitingRoomBootstrapFor(roomCode)) {
      queueMemberDelta({ type: "left", roomCode, member });
      return;
    }
    if (!currentState || currentState.roomCode !== roomCode) {
      return;
    }

    await applyRoomMemberState(
      applyMemberDelta(currentState, { type: "left", roomCode, member }),
    );
  }

  async function handleRoomStateMessage(
    nextState: RoomState,
    delivery: {
      version: number | undefined;
      receivedAtMs: number;
      delta: boolean;
    },
    playbackAnchorAtMs: number,
    relayAnchorMs: number | undefined,
  ): Promise<void> {
    args.expirePendingLocalShareIfNeeded();
    const decision = decideIncomingRoomState({
      currentRoomState: args.roomSessionState.roomState,
      normalizedPendingLocalShareUrl: args.normalizeUrl(
        args.getActivePendingLocalShareUrl(),
      ),
      normalizedIncomingSharedUrl: args.normalizeUrl(
        nextState.sharedVideo?.url,
      ),
    });

    if (decision.kind === "ignore-stale") {
      // A newer share can win while the local marker is waiting for a
      // snapshot that never arrives. Keep its revision and recover on release.
      roomVersion = delivery.version;
      if (!delivery.delta) args.roomRefresh.receiveFullState("discarded");
      args.roomRefresh.deferUntilShareSettles();
      args.log(
        "background",
        `Ignored stale room state while waiting for ${args.shareState.pendingLocalShareUrl}; received ${nextState.sharedVideo?.url ?? "none"}`,
      );
      return;
    }

    if (isSharedVideoChange(decision.previousSharedUrl, nextState)) {
      if (!decision.confirmedPendingLocalShare) {
        args.shareState.lastOpenedSharedUrl = null;
      }
      args.log(
        "background",
        `Shared video switched to ${nextState.sharedVideo?.url ?? "none"}`,
      );
      args.shareState.pendingShareToast = createPendingShareToast(nextState);
    }

    const resolvedState = delivery.delta
      ? nextState
      : consumePendingMemberDeltas(nextState);
    if (!delivery.delta) {
      stopWaitingForBootstrapRoomState(false);
      args.roomRefresh.receiveFullState("applied");
      lastFullAt = delivery.receivedAtMs;
    }
    roomVersion = delivery.version;
    // Anchored before the state becomes observable and before anything awaits:
    // from here a rehydrating content script can read it and a member delta can
    // rewrap it, and whichever of those compensates first must find the arrival
    // already recorded rather than anchoring the snapshot at its own moment.
    args.markPlaybackArrival(
      resolvedState.playback,
      playbackAnchorAtMs,
      resolvedState.roomCode,
      relayAnchorMs,
    );
    args.roomSessionState.roomState = resolvedState;
    args.roomSessionState.roomCode = resolvedState.roomCode;
    args.connectionState.lastError = null;

    if (!delivery.delta && decision.confirmedPendingLocalShare) {
      args.confirmShareSnapshot();
    }

    // Disconnect keeps the cached object for rejoin, so a reference check
    // alone cannot invalidate a delivery that outlives its connection.
    const isCurrent = captureDeliveryGuard();
    await args.persistState();
    // A member delta can rewrap this share while persistence waits. It
    // delivers playback itself but does not open the shared tab.
    const current = args.roomSessionState.roomState;
    if (
      !isCurrent() ||
      !current ||
      current.roomCode !== resolvedState.roomCode ||
      current.sharedVideo !== resolvedState.sharedVideo ||
      current.playback !== resolvedState.playback
    )
      return;
    await args.ensureSharedVideoOpen(current);

    // Handlers are started with `void handleServerMessage(...)` per socket message
    // and do not serialize, so a later state can take over while this one is
    // awaiting (`ensureSharedVideoOpen` may open a tab). Once that has happened
    // this handler has nothing left to deliver: the newer state is what the room
    // is, and its own handler applies and announces it.
    //
    // Pushing our snapshot anyway would move playback backwards. The content
    // script's staleness check is per actor
    // (`room-state-apply-controller` looks up `lastAppliedVersionByActor`), so an
    // older snapshot from a *different* member is not recognised as stale and gets
    // applied — the position is a real regression, not a dropped message. Even for
    // the same actor, compensating here would already have re-pointed the single
    // anchor at the older snapshot before the content script rejects it.
    if (!isCurrent() || args.roomSessionState.roomState !== resolvedState) {
      args.log(
        "background",
        `Dropped superseded room state for ${resolvedState.roomCode}`,
      );
      return;
    }

    // Anchored where the snapshot was actually current, not on reaching this
    // line: the awaits above can take a while and the room played on through
    // them. `resolvedState` and its own anchor, never a re-read of shared state —
    // a snapshot must only ever be paired with the anchor that belongs to it.
    const compensatedRoomState = args.compensateRoomState(
      resolvedState,
      playbackAnchorAtMs,
    );
    await args.notifyContentScripts({
      type: "background:apply-room-state",
      payload: compensatedRoomState,
      shareToast: getPendingShareToastFor(nextState),
    });
    if (args.roomSessionState.roomState === resolvedState) args.notifyAll();
  }

  function createPendingShareToast(
    state: RoomState,
  ): NonNullable<ShareState["pendingShareToast"]> {
    return createRoomPendingShareToast({
      state,
      normalizedSharedUrl: args.normalizeUrl(state.sharedVideo?.url),
      now: monotonicNow(),
      ttlMs: args.shareToastTtlMs,
    });
  }

  function getPendingShareToastFor(state: RoomState) {
    const result = getRoomPendingShareToastFor({
      pendingShareToast: args.shareState.pendingShareToast,
      state,
      normalizedPendingToastUrl: args.normalizeUrl(
        args.shareState.pendingShareToast?.videoUrl,
      ),
      normalizedSharedUrl: args.normalizeUrl(state.sharedVideo?.url),
      now: monotonicNow(),
    });
    args.shareState.pendingShareToast = result.pendingShareToast;
    return result.shareToast;
  }

  function beginRoomAction(
    action: RoomLifecycleAction,
    reason: string,
  ): number {
    ++roomAction;
    resetRoomHandshake();
    args.roomSessionState.roomCode = null;
    args.roomSessionState.joinToken = null;
    args.roomSessionState.memberToken = null;
    args.roomSessionState.memberId = null;
    args.roomSessionState.roomState = null;
    args.roomSessionState.pendingCreateRoom = false;
    args.shareState.lastOpenedSharedUrl = null;
    args.resetReconnectState();
    args.resetRoomLifecycleTransientState(action, reason);
    return roomAction;
  }

  async function clearCurrentRoomContext(
    reason: string,
    errorMessage: string | null = null,
  ): Promise<void> {
    args.log("background", `Clearing current room context (${reason})`);
    args.connectionState.lastError = errorMessage;
    beginRoomAction("leave-room", reason);
    await args.persistState();
    args.notifyAll();
  }

  async function requestCreateRoom(): Promise<void> {
    if (pendingJoin || args.roomSessionState.roomCode) args.disconnectSocket();
    const action = beginRoomAction("create-room", "create room requested");
    await args.persistState();
    if (action !== roomAction) return;
    await args.connect();
    if (action !== roomAction) return;
    if (args.connectionState.connected) {
      args.roomSessionState.pendingCreateRoom = false;
      args.sendToServer({
        type: "room:create",
        payload: {
          displayName: args.roomSessionState.displayName ?? undefined,
          protocolVersion: PROTOCOL_VERSION,
        },
      });
      return;
    }
    args.roomSessionState.pendingCreateRoom = true;
  }

  function requestJoinRoom(roomCode: string, joinToken: string): Promise<void> {
    // Retire an unresolved join or a previous membership before exposing
    // new credentials. The socket controller drops superseded replies.
    if (pendingJoin || args.roomSessionState.roomCode) {
      args.disconnectSocket();
    }
    const action = beginRoomAction("join-room", "join room requested");
    args.roomSessionState.pendingJoinRoomCode = roomCode.trim().toUpperCase();
    args.roomSessionState.pendingJoinToken = joinToken.trim();
    args.connectionState.lastError = null;
    args.log(
      "background",
      `Popup requested join for ${args.roomSessionState.pendingJoinRoomCode}`,
    );
    return new Promise<void>((resolve) => {
      startJoin(resolve);
      void connectForJoin(action).catch(() => {
        if (action !== roomAction || !pendingJoin) return;
        args.disconnectSocket();
        failJoin(t("connectionServerUnreachable"));
      });
    });
  }

  async function connectForJoin(action: number): Promise<void> {
    await args.persistState();
    if (action !== roomAction || !pendingJoin) return;
    // Generic errors have no request id. Check for competing writes AFTER
    // persistence and send synchronously on a clean live socket. A rejected
    // join leaves that socket reusable, preserving its per-session limits.
    if (args.roomSessionState.pendingJoinRequestSent) return;
    if (args.connectionState.connected && !args.canReuseSocketForJoin()) {
      args.disconnectSocket();
    }
    if (!args.connectionState.connected) {
      await args.connect();
      if (action !== roomAction || !pendingJoin) return;
    }
    if (!args.connectionState.connected) {
      // A successful probe can still be waiting for the socket's open event.
      if (args.connectionState.lastError)
        failJoin(args.connectionState.lastError);
      return;
    }
    const { pendingJoinRoomCode, pendingJoinToken, pendingJoinRequestSent } =
      args.roomSessionState;
    if (pendingJoinRoomCode && pendingJoinToken && !pendingJoinRequestSent) {
      sendJoinRequest(pendingJoinRoomCode, pendingJoinToken);
    }
  }

  async function requestLeaveRoom(): Promise<void> {
    args.log(
      "background",
      `Popup requested leave for ${args.roomSessionState.roomCode ?? "none"}`,
    );
    if (
      args.connectionState.connected &&
      !pendingJoin &&
      args.roomSessionState.roomCode
    ) {
      args.sendToServer({
        type: "room:leave",
        payload: args.roomSessionState.memberToken
          ? { memberToken: args.roomSessionState.memberToken }
          : undefined,
      });
    }
    args.connectionState.lastError = null;
    beginRoomAction("leave-room", "leave room requested");
    args.disconnectSocket();
    await args.persistState();
    args.notifyAll();
  }

  return {
    sendJoinRequest,
    onSocketClosed,
    handleServerMessage,
    clearCurrentRoomContext,
    requestCreateRoom,
    requestJoinRoom,
    requestLeaveRoom,
  };
}
