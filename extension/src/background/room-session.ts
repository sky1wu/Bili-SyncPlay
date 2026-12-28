import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type ServerMessage,
  type ErrorCode,
  type RoomState,
} from "@bili-syncplay/protocol";
import type { PersistedSessionState } from "../shared/storage";
import type { ConnectionState } from "./runtime-state";
import { isSocketWritable } from "./socket-manager";
import { nextPendingSeek, type PendingSeek } from "./playback-delivery";

type Transport = Pick<
  ConnectionState,
  "connected" | "socket" | "socketGeneration"
>;
type EntryRequest = Extract<
  ClientMessage,
  { type: "room:create" | "room:join" }
>;
type EntryReply = Extract<
  ServerMessage,
  { type: "room:created" | "room:joined" }
>;
type Invite = Readonly<{ roomCode: string; joinToken: string }>;
type Target = Invite &
  Readonly<{ memberToken: string | null; memberId: string | null }>;
type Member = Invite &
  Readonly<{
    memberToken: string;
    memberId: string;
    socketGeneration: number;
    serverProtocolVersion: number;
  }>;
type CreateSource = "popup" | "share";
type PendingFrame<T extends "room:state" | "room:playback-updated"> = {
  message: Extract<ServerMessage, { type: T }>;
  receivedAtMs: number;
};
export interface CreationFrames {
  full?: PendingFrame<"room:state">;
  playback?: PendingFrame<"room:playback-updated">;
}

type Phase =
  | { kind: "idle" }
  | { kind: "create-pending"; source: CreateSource }
  | { kind: "creating"; source: CreateSource; socketGeneration: number }
  | { kind: "awaiting-share"; admission: Member; frames: CreationFrames }
  | { kind: "join-pending"; invite: Invite }
  | { kind: "joining"; invite: Invite; socketGeneration: number }
  | { kind: "recovering"; target: Target; cache: RoomState | null }
  | {
      kind: "rejoining";
      target: Target;
      cache: RoomState | null;
      socketGeneration: number;
    }
  | { kind: "awaiting-snapshot"; member: Member; cache: RoomState | null }
  | {
      kind: "ready";
      member: Member;
      cache: RoomState;
      pendingSeek?: PendingSeek;
    };

/**
 * Owns the background's room lifecycle. Only an acknowledgement on the
 * requesting transport grants membership. Only a full snapshot grants access
 * to playback. The previous snapshot remains available for reconciliation.
 */
export class RoomSession {
  private state: Phase = { kind: "idle" };

  get phase() {
    return this.state.kind;
  }
  get pendingCreate(): boolean {
    return (
      this.phase === "create-pending" ||
      this.phase === "creating" ||
      this.phase === "awaiting-share"
    );
  }

  get pendingJoin(): Invite | null {
    return "invite" in this.state ? this.state.invite : null;
  }

  get target(): Target | null {
    const state = this.state;
    if ("member" in state) return state.member;
    return "target" in state ? state.target : null;
  }

  get cache(): RoomState | null {
    return "cache" in this.state ? this.state.cache : null;
  }

  get wantsConnection(): boolean {
    return this.target !== null || this.phase === "create-pending";
  }

  // This is a hint for deferring an offline autoplay, never a grant to send.
  get ownedCachedVideo(): boolean {
    const target = this.target;
    return Boolean(
      target?.memberId &&
      target.memberToken &&
      this.cache?.sharedVideo?.sharedByMemberId === target.memberId,
    );
  }

  // The transport may already be CLOSING while connected still reads true.
  // A replacement invalidates the old identity before the new open event.
  access(connection: Transport) {
    const writable =
      connection.connected && isSocketWritable(connection.socket);
    const member = writable ? this.memberOn(connection.socketGeneration) : null;
    const snapshot =
      member && this.state.kind === "ready" ? this.state.cache : null;
    const canStartShare =
      snapshot !== null || (!this.target && !this.pendingJoin);
    return { writable, member, snapshot, canStartShare };
  }

  profileUpdate(
    connection: Transport,
    displayName: string | null,
  ): ClientMessage | null {
    const { member } = this.access(connection);
    return member && displayName
      ? {
          type: "profile:update",
          payload: { memberToken: member.memberToken, displayName },
        }
      : null;
  }

  // Already approved shares may wait for the membership to be confirmed.
  // New manual actions must additionally pass canStartShare.
  shareAction(connection: Transport) {
    const { member, writable } = this.access(connection);
    if (member) return "send";
    if (this.phase === "idle" || this.phase === "awaiting-share")
      return "create";
    if (!writable) return "connect";
    if (this.phase === "recovering" && !this.target?.memberToken)
      return "missing-token";
    return "queue";
  }

  view(connection: Transport) {
    const { member, snapshot } = this.access(connection);
    const target = this.target;
    return {
      // A popup joining manually still shows the server connection.
      connected: target ? Boolean(member) : connection.connected,
      roomCode: target?.roomCode ?? null,
      memberId: member?.memberId ?? null,
      roomState: snapshot,
      pendingCreateRoom: this.pendingCreate,
      pendingJoinRoomCode: this.pendingJoin?.roomCode ?? null,
    };
  }

  // A read by one tab must not consume the intent for the other tabs.
  // The broadcast path calls this only after its final admission/cache check.
  forContent(snapshot: RoomState, delivery: "read" | "broadcast"): RoomState {
    const state = this.state;
    if (
      state.kind !== "ready" ||
      state.cache !== snapshot ||
      !state.pendingSeek
    )
      return snapshot;
    if (delivery === "broadcast") state.pendingSeek = undefined;
    const { playback } = snapshot;
    if (!playback || playback.syncIntent) return snapshot;
    return {
      ...snapshot,
      playback: { ...playback, syncIntent: "explicit-seek" },
    };
  }

  memberOn(socketGeneration: number): Member | null {
    const state = this.state;
    return "member" in state &&
      state.member.socketGeneration === socketGeneration
      ? state.member
      : null;
  }

  hasSupersededRequest(socketGeneration: number): boolean {
    if (this.state.kind === "awaiting-share")
      return this.state.admission.socketGeneration !== socketGeneration;
    return (
      "socketGeneration" in this.state &&
      this.state.socketGeneration !== socketGeneration
    );
  }

  joiningRoom(socketGeneration: number): string | null {
    const state = this.state;
    if (
      state.kind === "awaiting-share" &&
      state.admission.socketGeneration === socketGeneration
    )
      return state.admission.roomCode;
    if (state.kind === "joining" && state.socketGeneration === socketGeneration)
      return state.invite.roomCode;
    if (
      state.kind === "rejoining" &&
      state.socketGeneration === socketGeneration
    )
      return state.target.roomCode;
    return null;
  }

  restore(saved: PersistedSessionState): void {
    const { roomCode, joinToken, memberId, memberToken, roomState } = saved;
    this.state =
      roomCode && joinToken
        ? {
            kind: "recovering",
            target: { roomCode, joinToken, memberId, memberToken },
            cache: roomState?.roomCode === roomCode ? roomState : null,
          }
        : { kind: "idle" };
  }

  saved(): PersistedSessionState {
    const target = this.target;
    return {
      roomCode: target?.roomCode ?? null,
      joinToken: target?.joinToken ?? null,
      memberId: target?.memberId ?? null,
      memberToken: target?.memberToken ?? null,
      roomState: this.cache,
    };
  }

  clear(): void {
    this.state = { kind: "idle" };
  }

  // A second action, even for the same invite, invalidates the first
  // action's storage and connection continuations.
  queueCreate(source: CreateSource): () => boolean {
    const intent: Phase = { kind: "create-pending", source };
    this.state = intent;
    return () => this.state === intent;
  }

  // A replacement may inherit an already dispatched create. A cancelled
  // share must retire that transport so a late room:created cannot take over.
  cancelShareCreate(reason: "replace" | "cancel"): boolean {
    const state = this.state;
    if (
      state.kind !== "awaiting-share" &&
      !(
        (state.kind === "create-pending" || state.kind === "creating") &&
        state.source === "share"
      )
    )
      return false;
    if (state.kind !== "create-pending" && reason === "replace") return false;
    this.clear();
    return true;
  }

  queueJoin(roomCode: string, joinToken: string): () => boolean {
    const invite = {
      roomCode: roomCode.trim().toUpperCase(),
      joinToken: joinToken.trim(),
    };
    const intent: Phase = { kind: "join-pending", invite };
    this.state = intent;
    return () => this.state === intent;
  }

  // Emit each intent once, whether the socket opened first or the caller
  // found it open after an await. Only stored memberships can be resumed.
  nextRequest(
    socketGeneration: number,
    displayName: string | null,
  ): EntryRequest | null {
    const state = this.state;
    const profile = {
      displayName: displayName ?? undefined,
      protocolVersion: PROTOCOL_VERSION,
    };
    if (state.kind === "create-pending") {
      this.state = { kind: "creating", source: state.source, socketGeneration };
      return { type: "room:create", payload: profile };
    }
    if (state.kind === "join-pending") {
      this.state = { kind: "joining", invite: state.invite, socketGeneration };
      return { type: "room:join", payload: { ...state.invite, ...profile } };
    }
    const target = this.target;
    if (
      !target ||
      this.memberOn(socketGeneration) ||
      this.joiningRoom(socketGeneration)
    )
      return null;
    this.state = {
      kind: "rejoining",
      target,
      cache: this.cache,
      socketGeneration,
    };
    const { roomCode, joinToken, memberToken } = target;
    return {
      type: "room:join",
      payload: {
        roomCode,
        joinToken,
        ...(memberToken ? { memberToken } : {}),
        ...profile,
      },
    };
  }

  accept(
    reply: EntryReply,
    socketGeneration: number,
    sharePrepared = false,
  ): boolean {
    const { roomCode, memberId, memberToken, serverProtocolVersion } =
      reply.payload;
    let joinToken: string;
    if (reply.type === "room:created") {
      if (
        this.state.kind !== "creating" ||
        this.state.socketGeneration !== socketGeneration
      )
        return false;
      joinToken = reply.payload.joinToken;
    } else {
      const invite = this.pendingJoin ?? this.target;
      if (!invite || this.joiningRoom(socketGeneration) !== roomCode)
        return false;
      joinToken = invite.joinToken;
    }
    const member = {
      roomCode,
      joinToken,
      memberId,
      memberToken,
      socketGeneration,
      serverProtocolVersion: serverProtocolVersion ?? 1,
    };
    if (
      this.state.kind === "creating" &&
      this.state.source === "share" &&
      !sharePrepared
    ) {
      // A replacement share is still reading its tab. Membership becomes
      // visible only when both the create reply and a valid share exist.
      this.state = { kind: "awaiting-share", admission: member, frames: {} };
      return false;
    }
    this.state = { kind: "awaiting-snapshot", member, cache: this.cache };
    return true;
  }

  // Keep a bounded bootstrap while the replacement tab is read. Preserve
  // original receipt times for playback age and replay through normal guards.
  stageCreationFrame(
    message: Extract<
      ServerMessage,
      { type: "room:state" | "room:playback-updated" }
    >,
    receivedAtMs: number,
    socketGeneration: number,
  ): boolean {
    const state = this.state;
    if (state.kind !== "awaiting-share") return false;
    if (
      state.admission.socketGeneration !== socketGeneration ||
      state.admission.roomCode !== message.payload.roomCode
    )
      return true;
    const { frames } = state;
    const previous =
      frames.playback?.message.payload.roomVersion ??
      frames.full?.message.payload.roomVersion;
    if (message.type === "room:state") {
      const { roomVersion } = message.payload;
      if (
        previous !== undefined &&
        (roomVersion === undefined || roomVersion < previous)
      )
        return true;
      frames.full = { message, receivedAtMs };
      frames.playback = undefined;
    } else if (
      previous === undefined ||
      message.payload.roomVersion > previous
    ) {
      frames.playback = { message, receivedAtMs };
    }
    return true;
  }

  completeShareCreate(socketGeneration: number): CreationFrames | null {
    const state = this.state;
    if (
      state.kind !== "awaiting-share" ||
      state.admission.socketGeneration !== socketGeneration
    )
      return null;
    this.state = {
      kind: "awaiting-snapshot",
      member: state.admission,
      cache: null,
    };
    return state.frames;
  }

  apply(
    snapshot: RoomState,
    delivery: "full" | "playback" | "members",
    socketGeneration: number,
    revision?: number,
  ): boolean {
    const member = this.memberOn(socketGeneration);
    if (!member || member.roomCode !== snapshot.roomCode) return false;
    if (this.state.kind === "awaiting-snapshot" && delivery !== "full") {
      if (delivery === "playback") return false;
      this.state = { kind: "awaiting-snapshot", member, cache: snapshot };
    } else {
      const previous = this.state.kind === "ready" ? this.state : undefined;
      const pendingSeek = nextPendingSeek(
        previous,
        snapshot,
        member.memberId,
        delivery === "members" ? previous?.pendingSeek?.revision : revision,
      );
      this.state = { kind: "ready", member, cache: snapshot, pendingSeek };
    }
    return true;
  }

  // General server errors carry no join request id. Only the request that
  // actually went out on this socket can be rejected.
  errorAction(code: ErrorCode, tagged: boolean, socketGeneration: number) {
    if (tagged && !this.memberOn(socketGeneration)) return "ignore";
    if (this.phase === "join-pending" || this.phase === "create-pending")
      return "ignore";
    if (this.state.kind === "awaiting-share") {
      return this.state.admission.socketGeneration === socketGeneration
        ? "create-failed"
        : "ignore";
    }
    if (this.state.kind === "creating") {
      return this.state.socketGeneration === socketGeneration
        ? "create-failed"
        : "ignore";
    }
    if (this.phase === "joining") {
      if (
        !this.joiningRoom(socketGeneration) ||
        code === "member_token_invalid" ||
        code === "not_in_room"
      )
        return "ignore";
      return "join-failed";
    }
    if (this.phase === "idle") return "report";
    if (!this.memberOn(socketGeneration) && !this.joiningRoom(socketGeneration))
      return "ignore";
    // Invalid membership can mean another connection took the seat or an
    // admin revoked it. Never retry anonymously or take the seat back.
    if (
      code === "room_not_found" ||
      code === "join_token_invalid" ||
      code === "member_token_invalid" ||
      code === "unsupported_protocol_version"
    )
      return "forget";
    return this.phase === "rejoining" ? "retry" : "report";
  }

  disconnected(): void {
    const target = this.target;
    if (target) {
      this.state = {
        kind: "recovering",
        target,
        cache: this.cache,
      };
    } else if (this.state.kind !== "create-pending") {
      // A create which was already sent might have succeeded. Repeating it
      // could create a second room. Only the unsent intent is retryable.
      this.clear();
    }
  }
}
