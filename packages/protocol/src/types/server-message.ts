import type { ErrorCode, RoomCode } from "./common.js";
import type { PlaybackState, RoomMember, RoomState } from "./domain.js";

export interface RoomCreatedMessage {
  type: "room:created";
  payload: {
    roomCode: RoomCode;
    memberId: string;
    joinToken: string;
    memberToken: string;
    serverProtocolVersion?: number;
  };
}

export interface RoomJoinedMessage {
  type: "room:joined";
  payload: {
    roomCode: RoomCode;
    memberId: string;
    memberToken: string;
    serverProtocolVersion?: number;
  };
}

/**
 * `room:state` payload: the room state, plus how stale its playback snapshot
 * already was when the server sent it.
 *
 * `playbackAgeMs` deliberately lives here rather than inside `PlaybackState`,
 * and is deliberately a *duration* rather than a timestamp:
 *
 * - A duration is safe to send across two disagreeing clocks — the receiver
 *   only ever adds it to an anchor of its own. A timestamp is not: subtracting
 *   a server timestamp from a local one measures the clock disagreement, which
 *   is not a duration and drifts on its own.
 * - The age is only true at the instant of sending, so it must be computed per
 *   send and must never be stored in the room state. Keeping it off
 *   `PlaybackState` — the shape the server persists and the shape clients send
 *   in `playback:update` — makes storing it structurally impossible instead of
 *   a rule someone has to remember.
 *
 * Optional for backward compatibility: legacy servers omit it, and receivers
 * treat a missing value as 0 (the pre-#212 behaviour of assuming a freshly
 * arrived snapshot is current).
 */
export interface RoomStatePayload extends RoomState {
  /** v7: persisted room revision, scoped to this room lifetime. */
  roomVersion?: number;
  playbackAgeMs?: number;
  /** v6: monotonic milliseconds since the first playback snapshot sent
   * on this socket. Only differences on the same connection are meaningful. */
  relayElapsedMs?: number;
}

export interface RoomPlaybackUpdatedMessage {
  type: "room:playback-updated";
  payload: Pick<
    RoomStatePayload,
    "roomCode" | "playbackAgeMs" | "relayElapsedMs"
  > & {
    roomVersion: number;
    playback: PlaybackState;
  };
}

export interface RoomStateMessage {
  type: "room:state";
  payload: RoomStatePayload;
}

export interface RoomMemberJoinedMessage {
  type: "room:member-joined";
  payload: {
    roomCode: RoomCode;
    member: RoomMember;
  };
}

export interface RoomMemberLeftMessage {
  type: "room:member-left";
  payload: {
    roomCode: RoomCode;
    member: RoomMember;
  };
}

export interface ShareResultMessage {
  type: "video:share-result";
  payload: { shareRequestId: number; accepted: boolean };
}

export interface ErrorMessage {
  type: "error";
  payload: {
    shareRequestId?: number;
    code: ErrorCode;
    message: string;
  };
}

export interface SyncPongMessage {
  type: "sync:pong";
  payload: {
    clientSendTime: number;
    serverReceiveTime: number;
    serverSendTime: number;
  };
}

export type AnnouncementLevel = "info" | "warning";

/** Upper bounds every receiver enforces, shared with the admin form. */
export const ANNOUNCEMENT_ID_MAX_LENGTH = 64;
export const ANNOUNCEMENT_MESSAGE_MAX_LENGTH = 500;

/**
 * An operator notice, e.g. "maintenance tonight at 04:30, about 5 minutes".
 *
 * `expiresInMs` is a duration, for the reason `RoomStatePayload.playbackAgeMs`
 * is one: the server's clock and the receiver's disagree, so the receiver adds
 * it to an anchor of its own instead of comparing a server timestamp with a
 * local one. It is computed per send and is only true at that instant.
 *
 * `scheduledAt` is the exception and deliberately so: it is a wall-clock time
 * for a person to read ("04:30"), never compared against a local clock to
 * decide anything.
 */
export interface Announcement {
  /** Stable per publication; receivers remember dismissals by it. */
  id: string;
  level: AnnouncementLevel;
  message: string;
  /** Epoch milliseconds of the announced event, for display only. */
  scheduledAt?: number;
  expiresInMs: number;
}

/**
 * The server's CURRENT announcement, not an event: `null` means there is none
 * (withdrawn or expired). Sending it again is harmless — receivers replace what
 * they hold — which is what lets the server resend it on every join instead of
 * keeping a delivery trail. Only sent to clients that announced protocol
 * version 5 or later.
 */
export interface ServerAnnouncementMessage {
  type: "server:announcement";
  payload: {
    announcement: Announcement | null;
  };
}

export type ServerMessage =
  | RoomCreatedMessage
  | RoomJoinedMessage
  | RoomPlaybackUpdatedMessage
  | RoomStateMessage
  | RoomMemberJoinedMessage
  | RoomMemberLeftMessage
  | ShareResultMessage
  | ErrorMessage
  | SyncPongMessage
  | ServerAnnouncementMessage;
