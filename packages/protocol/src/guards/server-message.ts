import {
  ANNOUNCEMENT_ID_MAX_LENGTH,
  ANNOUNCEMENT_MESSAGE_MAX_LENGTH,
  type Announcement,
  type AnnouncementLevel,
  type ErrorMessage,
  type RoomCreatedMessage,
  type RoomJoinedMessage,
  type RoomMemberJoinedMessage,
  type RoomMemberLeftMessage,
  type RoomPlaybackUpdatedMessage,
  type RoomStateMessage,
  type RoomStatePayload,
  type ServerAnnouncementMessage,
  type ServerMessage,
  type SyncPongMessage,
} from "../types/server-message.js";
import type {
  PlaybackState,
  RoomMember,
  RoomState,
  SharedVideo,
} from "../types/domain.js";
import { isPlaybackSyncIntent } from "../types/domain.js";
import {
  isActorId,
  isBilibiliUrl,
  isFiniteNumber,
  isOptionalString,
  isOptionalPositiveInteger,
  isPlaybackPlayState,
  isRecord,
  isRoomCode,
  isShareRequestId,
  isString,
  isToken,
  isVideoId,
} from "./primitives.js";

const DISPLAY_NAME_MAX_LENGTH = 32;
const TITLE_MAX_LENGTH = 128;
const URL_MAX_LENGTH = 512;

function isBoundedString(value: unknown, maxLength: number): value is string {
  return isString(value) && value.length <= maxLength;
}

function isSharedVideo(value: unknown): value is SharedVideo {
  return (
    isRecord(value) &&
    isBoundedString(value.videoId, TITLE_MAX_LENGTH) &&
    isVideoId(value.videoId) &&
    isBoundedString(value.url, URL_MAX_LENGTH) &&
    isBilibiliUrl(value.url) &&
    isBoundedString(value.title, TITLE_MAX_LENGTH) &&
    isOptionalString(value.sharedByMemberId) &&
    (value.sharedByMemberId === undefined ||
      isActorId(value.sharedByMemberId)) &&
    (value.sharedByDisplayName === undefined ||
      isBoundedString(value.sharedByDisplayName, DISPLAY_NAME_MAX_LENGTH))
  );
}

function isPlaybackState(value: unknown): value is PlaybackState {
  return (
    isRecord(value) &&
    isBoundedString(value.url, URL_MAX_LENGTH) &&
    isFiniteNumber(value.currentTime) &&
    isPlaybackPlayState(value.playState) &&
    (value.syncIntent === undefined ||
      isPlaybackSyncIntent(value.syncIntent)) &&
    (value.userInitiated === undefined ||
      typeof value.userInitiated === "boolean") &&
    (value.naturalEnd === undefined || typeof value.naturalEnd === "boolean") &&
    isFiniteNumber(value.playbackRate) &&
    isFiniteNumber(value.updatedAt) &&
    isFiniteNumber(value.serverTime) &&
    isActorId(value.actorId) &&
    isFiniteNumber(value.seq)
  );
}

export function isRoomMember(value: unknown): value is RoomMember {
  return (
    isRecord(value) &&
    isActorId(value.id) &&
    isBoundedString(value.name, DISPLAY_NAME_MAX_LENGTH)
  );
}

export function isRoomState(value: unknown): value is RoomState {
  return (
    isRecord(value) &&
    isRoomCode(value.roomCode) &&
    (value.sharedVideo === null || isSharedVideo(value.sharedVideo)) &&
    (value.playback === null || isPlaybackState(value.playback)) &&
    Array.isArray(value.members) &&
    value.members.every((member) => isRoomMember(member))
  );
}

function isRoomCreatedMessage(value: unknown): value is RoomCreatedMessage {
  return (
    isRecord(value) &&
    value.type === "room:created" &&
    isRecord(value.payload) &&
    isRoomCode(value.payload.roomCode) &&
    isActorId(value.payload.memberId) &&
    isToken(value.payload.joinToken) &&
    isToken(value.payload.memberToken) &&
    isOptionalPositiveInteger(value.payload.serverProtocolVersion)
  );
}

function isRoomJoinedMessage(value: unknown): value is RoomJoinedMessage {
  return (
    isRecord(value) &&
    value.type === "room:joined" &&
    isRecord(value.payload) &&
    isRoomCode(value.payload.roomCode) &&
    isActorId(value.payload.memberId) &&
    isToken(value.payload.memberToken) &&
    isOptionalPositiveInteger(value.payload.serverProtocolVersion)
  );
}

export function isRoomStatePayload(value: unknown): value is RoomStatePayload {
  return (
    isRecord(value) &&
    isRoomState(value) &&
    (value.roomVersion === undefined || isRoomVersion(value.roomVersion)) &&
    validDeliveryTimes(value)
  );
}

function isRoomVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isRoomPlaybackPayload(
  value: unknown,
): value is RoomPlaybackUpdatedMessage["payload"] {
  return (
    isRecord(value) &&
    isRoomCode(value.roomCode) &&
    isRoomVersion(value.roomVersion) &&
    isPlaybackState(value.playback) &&
    isBilibiliUrl(value.playback.url) &&
    validDeliveryTimes(value)
  );
}

function validDeliveryTimes({
  playbackAgeMs,
  relayElapsedMs,
}: Record<string, unknown>): boolean {
  // A negative age is not a duration; rejecting it here keeps receivers from
  // having to decide what "the snapshot is from the future" means.
  return (
    (playbackAgeMs === undefined ||
      (isFiniteNumber(playbackAgeMs) && playbackAgeMs >= 0)) &&
    (relayElapsedMs === undefined ||
      (isFiniteNumber(relayElapsedMs) && relayElapsedMs >= 0))
  );
}

function isRoomStateMessage(value: unknown): value is RoomStateMessage {
  return (
    isRecord(value) &&
    value.type === "room:state" &&
    isRoomStatePayload(value.payload)
  );
}

function isRoomMemberJoinedMessage(
  value: unknown,
): value is RoomMemberJoinedMessage {
  return (
    isRecord(value) &&
    value.type === "room:member-joined" &&
    isRecord(value.payload) &&
    isRoomCode(value.payload.roomCode) &&
    isRoomMember(value.payload.member)
  );
}

function isRoomMemberLeftMessage(
  value: unknown,
): value is RoomMemberLeftMessage {
  return (
    isRecord(value) &&
    value.type === "room:member-left" &&
    isRecord(value.payload) &&
    isRoomCode(value.payload.roomCode) &&
    isRoomMember(value.payload.member)
  );
}

export function isErrorMessage(value: unknown): value is ErrorMessage {
  return (
    isRecord(value) &&
    value.type === "error" &&
    isRecord(value.payload) &&
    (value.payload.shareRequestId === undefined ||
      isShareRequestId(value.payload.shareRequestId)) &&
    isBoundedString(value.payload.code, 32) &&
    isBoundedString(value.payload.message, TITLE_MAX_LENGTH)
  );
}

function isSyncPongMessage(value: unknown): value is SyncPongMessage {
  return (
    isRecord(value) &&
    value.type === "sync:pong" &&
    isRecord(value.payload) &&
    isFiniteNumber(value.payload.clientSendTime) &&
    isFiniteNumber(value.payload.serverReceiveTime) &&
    isFiniteNumber(value.payload.serverSendTime)
  );
}

const ANNOUNCEMENT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isAnnouncementLevel(
  value: unknown,
): value is AnnouncementLevel {
  return value === "info" || value === "warning";
}

export function isAnnouncement(value: unknown): value is Announcement {
  return (
    isRecord(value) &&
    isString(value.id) &&
    value.id.length > 0 &&
    value.id.length <= ANNOUNCEMENT_ID_MAX_LENGTH &&
    ANNOUNCEMENT_ID_PATTERN.test(value.id) &&
    isAnnouncementLevel(value.level) &&
    isString(value.message) &&
    value.message.trim().length > 0 &&
    value.message.length <= ANNOUNCEMENT_MESSAGE_MAX_LENGTH &&
    (value.scheduledAt === undefined ||
      (isFiniteNumber(value.scheduledAt) && value.scheduledAt >= 0)) &&
    // A remaining lifetime of zero is an announcement that already ended; the
    // server sends `null` for that instead.
    isFiniteNumber(value.expiresInMs) &&
    value.expiresInMs > 0
  );
}

function isServerAnnouncementMessage(
  value: unknown,
): value is ServerAnnouncementMessage {
  return (
    isRecord(value) &&
    value.type === "server:announcement" &&
    isRecord(value.payload) &&
    (value.payload.announcement === null ||
      isAnnouncement(value.payload.announcement))
  );
}

export function isServerMessage(value: unknown): value is ServerMessage {
  if (!isRecord(value) || !isString(value.type)) {
    return false;
  }

  switch (value.type) {
    case "room:created":
      return isRoomCreatedMessage(value);
    case "room:joined":
      return isRoomJoinedMessage(value);
    case "room:playback-updated":
      return isRoomPlaybackPayload(value.payload);
    case "room:state":
      return isRoomStateMessage(value);
    case "room:member-joined":
      return isRoomMemberJoinedMessage(value);
    case "room:member-left":
      return isRoomMemberLeftMessage(value);
    case "video:share-result":
      return (
        isRecord(value.payload) &&
        isShareRequestId(value.payload.shareRequestId) &&
        typeof value.payload.accepted === "boolean"
      );
    case "error":
      return isErrorMessage(value);
    case "sync:pong":
      return isSyncPongMessage(value);
    case "server:announcement":
      return isServerAnnouncementMessage(value);
    default:
      return false;
  }
}
