import type {
  RoomMember,
  RoomState,
  ServerMessage,
  ClientMessage,
} from "@bili-syncplay/protocol";
import type { CreationFrames } from "./room-session";
import type { RoomRefreshController } from "./room-refresh-controller";
import type { ShareController } from "./share-controller";
import type { ContentNotification } from "./content-bus";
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
// A sent create cannot be replayed safely. Bound the wait for its result.
const CREATE_TIMEOUT_MS = 10_000;
type PendingMemberDelta = {
  type: "joined" | "left";
  roomCode: string;
  member: RoomMember;
};

// Driven by incoming playback, so idle rooms never poll.
const FULL_REFRESH_INTERVAL_MS = 60_000;
const DEFAULT_BOOTSTRAP_ROOM_STATE_TIMEOUT_MS = 5_000;

export interface RoomSessionController {
  onSocketOpen(): void;
  createRoomForShare(): Promise<void>;
  cancelRoomForShare(reason: "replace" | "cancel"): void;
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
  notifyContentScripts: (read: ContentNotification) => Promise<void>;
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
  const { session } = args.roomSessionState;
  const member = () => session.access(args.connectionState).member;
  // The deadline owns only resources. The session decides whether a reply
  // belongs to a manual join, a rejoin or an established room.
  let entryDeadline: {
    timer: ReturnType<typeof globalThis.setTimeout>;
    expiresAt: number;
    expire: () => void;
    resolve?: () => void;
  } | null = null;
  let pendingMemberDeltas: PendingMemberDelta[] = [];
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
    return (
      (bootstrapRoomStateTimer !== null && member()?.roomCode === roomCode) ||
      session.joiningRoom(args.connectionState.socketGeneration) === roomCode
    );
  }

  function stopWaitingForBootstrapRoomState(resetBaseline = true): void {
    if (resetBaseline) {
      args.roomRefresh.cancel();
      roomVersion = undefined;
      lastFullAt = 0;
    }
    if (bootstrapRoomStateTimer !== null) {
      globalThis.clearTimeout(bootstrapRoomStateTimer);
      bootstrapRoomStateTimer = null;
    }
  }

  // A closing transport loses its write permission before the close event.
  // Every admission has its own identity, even on a same-room reconnect.
  function captureDeliveryGuard(): () => boolean {
    const admitted = member();
    return () => admitted !== null && member() === admitted;
  }

  async function expireBootstrapRoomStateWait(
    isCurrent: () => boolean,
  ): Promise<void> {
    if (bootstrapRoomStateTimer === null || !isCurrent()) return;
    // The deadline bounds only the member queue. Snapshot access is still
    // withheld until a full state arrives.
    bootstrapRoomStateTimer = null;
    const roomCode = member()?.roomCode;
    if (!roomCode) {
      clearPendingMemberDeltas();
      return;
    }
    if (!hasPendingMemberDeltasForRoom(roomCode)) {
      return;
    }

    const currentState = session.cache;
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
    args.roomRefresh.awaitBootstrap();
    const isCurrent = captureDeliveryGuard();
    bootstrapRoomStateTimer = globalThis.setTimeout(() => {
      void expireBootstrapRoomStateWait(isCurrent);
    }, bootstrapRoomStateTimeoutMs);
    const timerControls = bootstrapRoomStateTimer as {
      unref?: () => void;
    } | null;
    timerControls?.unref?.();
  }

  function startEntryDeadline(
    kind: "join" | "rejoin" | "create",
    resolve?: () => void,
  ): void {
    const timeout =
      kind === "join"
        ? JOIN_TIMEOUT_MS
        : kind === "create"
          ? CREATE_TIMEOUT_MS
          : REJOIN_TIMEOUT_MS;
    const expiresAt = monotonicNow() + timeout;
    const expire = () => {
      if (entryDeadline?.timer !== timer) return;
      if (kind === "create") {
        // The share's deadline includes the preceding tab lookup and may
        // already have elapsed before the creation deadline.
        args.expirePendingLocalShareIfNeeded();
        if (entryDeadline?.timer !== timer) return;
      }
      if (kind === "rejoin") {
        if (
          !session.hasSupersededRequest(args.connectionState.socketGeneration)
        )
          retryRejoin(t("rejoinTimeout"));
      } else {
        args.disconnectSocket();
        failEntry(t(kind === "join" ? "joinTimeout" : "roomCreateInterrupted"));
      }
    };
    const timer = globalThis.setTimeout(expire, timeout);
    entryDeadline = { timer, expiresAt, expire, resolve };
    (timer as { unref?: () => void }).unref?.();
  }

  // Timers can be dispatched late. A reply must not win solely because it
  // was delivered before the timeout callback.
  function expireEntryIfDue(): boolean {
    if (session.pendingCreate) {
      args.expirePendingLocalShareIfNeeded();
      if (!session.pendingCreate) return true;
    }
    if (!entryDeadline || monotonicNow() < entryDeadline.expiresAt)
      return false;
    entryDeadline.expire();
    return true;
  }

  function onSocketOpen(): void {
    const { socketGeneration } = args.connectionState;
    if (session.hasSupersededRequest(socketGeneration)) onSocketClosed();
    if (expireEntryIfDue() || !session.access(args.connectionState).writable)
      return;
    const request = session.nextRequest(
      socketGeneration,
      args.roomSessionState.displayName,
    );
    if (!request) return;
    if (session.phase === "rejoining") {
      // The replacement can open before the old socket dispatches close.
      resetRoomHandshake();
      startEntryDeadline("rejoin");
    } else if (request.type === "room:create") {
      startEntryDeadline("create");
    }
    args.sendToServer(request);
  }

  function finishEntry(): void {
    if (!entryDeadline) return;
    globalThis.clearTimeout(entryDeadline.timer);
    entryDeadline.resolve?.();
    entryDeadline = null;
  }

  function resetRoomHandshake(): void {
    finishEntry();
    clearPendingMemberDeltas();
    stopWaitingForBootstrapRoomState();
  }

  function retryRejoin(error: string): void {
    args.connectionState.lastError = error;
    session.disconnected();
    resetRoomHandshake();
    args.retryConnection();
    args.notifyAll();
  }

  function failEntry(error: string): void {
    const invite = session.pendingJoin;
    if (invite)
      args.log("background", `Join failed for room ${invite.roomCode}`);
    args.connectionState.lastError = error;
    session.clear();
    resetRoomHandshake();
    args.resetRoomLifecycleTransientState(
      invite ? "join-room" : "create-room",
      invite ? "join failed" : "create failed",
    );
    args.notifyAll();
  }

  function onSocketClosed(): void {
    if (session.pendingJoin) {
      failEntry(
        args.connectionState.lastError ?? t("connectionServerUnreachable"),
      );
      return;
    }
    if (session.pendingCreate && session.phase !== "create-pending") {
      failEntry(args.connectionState.lastError ?? t("roomCreateInterrupted"));
      return;
    }
    session.disconnected();
    resetRoomHandshake();
  }

  async function establishMembership(frames?: CreationFrames): Promise<void> {
    args.connectionState.lastError = null;
    args.resetReconnectState();
    finishEntry();
    startWaitingForBootstrapRoomState();
    const update = session.profileUpdate(
      args.connectionState,
      args.roomSessionState.displayName,
    );
    if (update) args.sendToServer(update);
    args.onRoomEstablished();
    const isCurrent = captureDeliveryGuard();
    // Replay any bootstrap received while the tab read was pending before
    // yielding. A newer socket frame must observe the correct revision.
    const full = frames?.full;
    const playback = frames?.playback;
    await Promise.all([
      full && handleServerMessage(full.message, full.receivedAtMs),
      playback && handleServerMessage(playback.message, playback.receivedAtMs),
      args.persistState(),
    ]);
    if (isCurrent()) args.notifyAll();
  }

  async function handleServerMessage(
    message: ServerMessage,
    receivedAtMs = monotonicNow(),
  ): Promise<void> {
    if (expireEntryIfDue()) return;
    const { socketGeneration } = args.connectionState;
    switch (message.type) {
      case "room:created":
      case "room:joined": {
        if (
          !session.accept(
            message,
            socketGeneration,
            args.roomSessionState.pendingSharedVideo !== null,
          )
        )
          return;
        if (message.type === "room:created") clearPendingMemberDeltas();
        else clearPendingMemberDeltasExceptRoom(message.payload.roomCode);
        await establishMembership();
        return;
      }
      case "room:playback-updated":
      case "room:state": {
        if (session.stageCreationFrame(message, receivedAtMs, socketGeneration))
          return;
        const {
          roomCode,
          playback,
          playbackAgeMs,
          relayElapsedMs,
          roomVersion: version,
        } = message.payload;
        // A delayed read can cross a room change on the same socket.
        // Only the active room's snapshot can settle its refresh.
        if (roomCode !== member()?.roomCode) return;
        let state: RoomState;
        const current = session.cache;
        if (message.type === "room:playback-updated") {
          const { roomVersion: revision } = message.payload;
          if (roomVersion !== undefined && revision <= roomVersion) return;
          const sharedUrl = args.normalizeUrl(current?.sharedVideo?.url);
          if (
            !current ||
            current.roomCode !== roomCode ||
            session.phase !== "ready" ||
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
        const { code, message: detail, shareRequestId } = message.payload;
        args.logServerError(code, detail);
        const tagged = shareRequestId !== undefined;
        const action = session.errorAction(
          code,
          tagged,
          args.connectionState.socketGeneration,
        );
        // A rejected handshake can also reject a manual share already queued
        // behind it. Tagged errors are correlated by the share controller.
        if (
          (tagged || (!session.pendingJoin && action !== "ignore")) &&
          args.handleShareReply(message, action === "forget")
        )
          return;
        if (action === "ignore") return;
        const error = localizeServerError(code, detail);
        if (action === "join-failed" || action === "create-failed") {
          if (session.phase === "awaiting-share") args.disconnectSocket();
          failEntry(error);
          return;
        }
        if (action === "forget") {
          args.disconnectSocket();
          await clearCurrentRoomContext(
            `server rejected stored room context: ${code}`,
            error,
          );
          return;
        }
        if (action === "retry") {
          retryRejoin(error);
          return;
        }
        args.connectionState.lastError = error;
        args.notifyAll();
        return;
      }
      case "sync:pong":
        return;
    }
  }

  async function applyRoomMemberState(nextState: RoomState): Promise<void> {
    const isCurrent = captureDeliveryGuard();
    if (!isCurrent()) return;
    const cacheOnly = session.phase === "awaiting-snapshot";
    if (
      !session.apply(
        nextState,
        "members",
        args.connectionState.socketGeneration,
      )
    )
      return;
    if (!cacheOnly) args.connectionState.lastError = null;

    await args.persistState();

    // Same hazard as `handleRoomStateMessage`: handlers do not serialize, so a
    // newer state can take over while this one awaits. This one carries the *older*
    // playback snapshot, and the content script's staleness check is per actor, so
    // pushing it would move playback backwards for real rather than being ignored.
    // The newer state carries the server's own member list, so nothing is lost by
    // dropping this delta — its join/leave toast comes from the content script
    // diffing that state.
    if (!isCurrent() || session.cache !== nextState) {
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

    // Member changes retain the existing playback anchor.
    await deliverRoomState(nextState, isCurrent);
    if (isCurrent()) args.notifyAll();
  }

  async function handleRoomMemberJoined(
    roomCode: string,
    member: RoomMember,
  ): Promise<void> {
    const currentState = session.cache;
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
    const currentState = session.cache;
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
      currentRoomState: session.cache,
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
    if (
      !session.apply(
        resolvedState,
        delivery.delta ? "playback" : "full",
        args.connectionState.socketGeneration,
        delivery.version,
      )
    )
      return;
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
    const current = session.cache;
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
    if (!isCurrent() || session.cache !== resolvedState) {
      args.log(
        "background",
        `Dropped superseded room state for ${resolvedState.roomCode}`,
      );
      return;
    }

    await deliverRoomState(resolvedState, isCurrent, playbackAnchorAtMs);
    if (isCurrent() && session.cache === resolvedState) args.notifyAll();
  }

  function deliverRoomState(
    state: RoomState,
    isCurrent: () => boolean,
    anchorAtMs?: number,
  ) {
    return args.notifyContentScripts(() => {
      // tabs.query can outlive a leave, a rejoin or a newer room update.
      // Compensate only after that wait, against this snapshot's own anchor.
      if (!isCurrent() || session.cache !== state) return null;
      return {
        type: "background:apply-room-state",
        payload: args.compensateRoomState(
          session.forContent(state, "broadcast"),
          anchorAtMs,
        ),
        shareToast:
          anchorAtMs === undefined ? null : getPendingShareToastFor(state),
      };
    });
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

  function beginRoomAction(action: RoomLifecycleAction, reason: string): void {
    session.clear();
    resetRoomHandshake();
    args.shareState.lastOpenedSharedUrl = null;
    args.resetReconnectState();
    args.resetRoomLifecycleTransientState(action, reason);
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

  async function startCreate(source: "popup" | "share"): Promise<void> {
    const pending = session.queueCreate(source);
    args.connectionState.lastError = null;
    try {
      await args.persistState();
      if (!pending()) return;
      await args.connect();
      if (!pending()) return;
      // A failed probe may already have scheduled a retry. An invalid
      // endpoint has no such continuation and must release the caller.
      const { lastError, reconnectTimer, connected } = args.connectionState;
      if (!connected && lastError && reconnectTimer === null) {
        failEntry(lastError);
        return;
      }
      onSocketOpen();
    } catch {
      if (!pending()) return;
      args.disconnectSocket();
      failEntry(t("roomCreateInterrupted"));
    }
  }

  async function requestCreateRoom(): Promise<void> {
    if (session.pendingCreate) return;
    if (session.phase !== "idle") args.disconnectSocket();
    beginRoomAction("create-room", "create room requested");
    await startCreate("popup");
  }

  async function createRoomForShare(): Promise<void> {
    if (session.phase === "idle") return startCreate("share");
    if (expireEntryIfDue()) return;
    const frames = session.completeShareCreate(
      args.connectionState.socketGeneration,
    );
    if (frames) await establishMembership(frames);
  }

  function cancelRoomForShare(reason: "replace" | "cancel"): void {
    if (!session.cancelShareCreate(reason)) return;
    resetRoomHandshake();
    args.disconnectSocket();
  }

  function requestJoinRoom(roomCode: string, joinToken: string): Promise<void> {
    // Retire any unresolved entry or previous membership before exposing new
    // credentials. The socket controller drops superseded replies.
    if (session.phase !== "idle") args.disconnectSocket();
    beginRoomAction("join-room", "join room requested");
    const pending = session.queueJoin(roomCode, joinToken);
    args.connectionState.lastError = null;
    args.log(
      "background",
      `Popup requested join for ${session.pendingJoin?.roomCode}`,
    );
    return new Promise<void>((resolve) => {
      startEntryDeadline("join", resolve);
      void connectForJoin(pending).catch(() => {
        if (!pending()) return;
        args.disconnectSocket();
        failEntry(t("connectionServerUnreachable"));
      });
    });
  }

  async function connectForJoin(pending: () => boolean): Promise<void> {
    await args.persistState();
    if (!pending()) return;
    // Only the requesting socket may supply this join's untagged errors.
    if (args.connectionState.connected && !args.canReuseSocketForJoin())
      args.disconnectSocket();
    if (!args.connectionState.connected) {
      await args.connect();
      if (!pending()) return;
    }
    if (!args.connectionState.connected && args.connectionState.lastError) {
      failEntry(args.connectionState.lastError);
      return;
    }
    onSocketOpen();
  }

  async function requestLeaveRoom(): Promise<void> {
    args.log(
      "background",
      `Popup requested leave for ${session.target?.roomCode ?? "none"}`,
    );
    const { member } = session.access(args.connectionState);
    if (member) {
      args.sendToServer({
        type: "room:leave",
        payload: { memberToken: member.memberToken },
      });
    }
    args.connectionState.lastError = null;
    beginRoomAction("leave-room", "leave room requested");
    args.disconnectSocket();
    await args.persistState();
    args.notifyAll();
  }

  return {
    onSocketOpen,
    onSocketClosed,
    handleServerMessage,
    clearCurrentRoomContext,
    requestCreateRoom,
    createRoomForShare,
    cancelRoomForShare,
    requestJoinRoom,
    requestLeaveRoom,
  };
}
