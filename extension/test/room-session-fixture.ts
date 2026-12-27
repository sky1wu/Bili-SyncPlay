import { PROTOCOL_VERSION, type RoomState } from "@bili-syncplay/protocol";
import { RoomSession } from "../src/background/room-session";

export function seedSession(
  session: RoomSession,
  options: {
    roomCode?: string;
    joinToken?: string;
    memberId?: string;
    memberToken?: string | null;
    socketGeneration?: number;
    serverProtocolVersion?: number;
    roomState?: RoomState | null;
    phase?: "recovering" | "rejoining" | "awaiting-snapshot" | "ready";
  } = {},
): RoomSession {
  const {
    roomCode = options.roomState?.roomCode ?? "ROOM01",
    joinToken = "join-token",
    memberId = "member-1",
    memberToken = "member-token-1",
    socketGeneration = 0,
    serverProtocolVersion = PROTOCOL_VERSION,
    roomState = { roomCode, members: [], sharedVideo: null, playback: null },
    phase = roomState ? "ready" : "awaiting-snapshot",
  } = options;
  session.restore({ roomCode, joinToken, memberId, memberToken, roomState });
  if (phase === "recovering") return session;
  session.nextRequest(socketGeneration, null);
  if (phase === "rejoining") return session;
  if (
    !memberToken ||
    !session.accept(
      {
        type: "room:joined",
        payload: { roomCode, memberId, memberToken, serverProtocolVersion },
      },
      socketGeneration,
    )
  )
    throw new Error("Expected an accepted membership");
  if (
    phase === "ready" &&
    (!roomState || !session.apply(roomState, "full", socketGeneration))
  )
    throw new Error("Expected an authoritative snapshot");
  return session;
}
