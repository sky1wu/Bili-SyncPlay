import { hasAttachedSocket, type AttachedSession } from "./types.js";

// Local membership can change while a room snapshot is being built. Neither
// a room code nor a member id alone identifies the original recipient.
export function captureRoomRecipient(session: AttachedSession) {
  const { socket, roomCode, deliveryId, memberId, memberToken } = session;
  return {
    session,
    isCurrent: () =>
      hasAttachedSocket(session) &&
      session.socket === socket &&
      session.roomCode === roomCode &&
      session.deliveryId === deliveryId &&
      session.memberId === memberId &&
      session.memberToken === memberToken,
  };
}

export type RoomRecipient = ReturnType<typeof captureRoomRecipient>;
