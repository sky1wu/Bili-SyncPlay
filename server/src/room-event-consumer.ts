import {
  hasAttachedSocket,
  type AttachedSession,
  type RoomStoreRoomState,
  type SendMessage,
  type Session,
} from "./types.js";
import type { RoomEventBus, RoomEventBusMessage } from "./room-event-bus.js";
import { captureRoomRecipient, type RoomRecipient } from "./room-recipient.js";
import type { ServerMessage } from "@bili-syncplay/protocol";
import {
  PLAYBACK_DELTA_PROTOCOL_VERSION,
  withPlaybackAge,
} from "./room-state-age.js";

const MEMBER_DELTA_PROTOCOL_VERSION = 2;
type MemberDeltaMessage = Extract<
  RoomEventBusMessage,
  { type: "room_member_joined" | "room_member_left" }
>;

function supportsIncrementalMemberEvents(session: Session): boolean {
  return (session.protocolVersion ?? 1) >= MEMBER_DELTA_PROTOCOL_VERSION;
}

function createMemberMessage(
  message: RoomEventBusMessage,
): ServerMessage | null {
  if (message.type === "room_member_joined") {
    return {
      type: "room:member-joined",
      payload: {
        roomCode: message.roomCode,
        member: {
          id: message.memberId,
          name: message.displayName,
        },
      },
    };
  }
  if (message.type === "room_member_left") {
    return {
      type: "room:member-left",
      payload: {
        roomCode: message.roomCode,
        member: {
          id: message.memberId,
          name: message.displayName,
        },
      },
    };
  }
  return null;
}

function isRoomEventRecipient(
  session: Session,
  roomCode: string,
): session is AttachedSession {
  return hasAttachedSocket(session) && session.roomCode === roomCode;
}

function isMemberDeltaRecipient(
  session: Session,
  message: MemberDeltaMessage,
): session is AttachedSession {
  return (
    isRoomEventRecipient(session, message.roomCode) &&
    session.memberId !== message.memberId
  );
}

export async function createRoomEventConsumer(options: {
  roomEventBus: RoomEventBus;
  getRoomStateByCode: (roomCode: string) => Promise<RoomStoreRoomState | null>;
  listLocalSessionsByRoom: (roomCode: string) => Session[];
  send: SendMessage;
  instanceId?: string;
  logEvent?: import("./types.js").LogEvent;
  now?: () => number;
}): Promise<{ close: () => Promise<void> }> {
  const now = options.now ?? Date.now;
  function sendFullState(
    recipients: RoomRecipient[],
    state: RoomStoreRoomState | null,
  ): void {
    if (!state) return;
    for (const { session, isCurrent } of recipients) {
      if (!isCurrent() || session.roomCode !== state.roomCode) continue;
      options.send(session.socket, {
        type: "room:state",
        payload: withPlaybackAge(state, now(), session),
      });
    }
  }

  const unsubscribe = await options.roomEventBus.subscribe(async (message) => {
    try {
      const localSessions = options.listLocalSessionsByRoom(message.roomCode);
      if (
        message.type === "room_member_joined" ||
        message.type === "room_member_left"
      ) {
        const memberMessage = createMemberMessage(message);
        if (!memberMessage) {
          return;
        }
        // Pin every recipient before the first await. A later legacy peer
        // can also change rooms during the first peer's shared lookup.
        const legacy: RoomRecipient[] = [];
        for (const session of localSessions) {
          if (!isMemberDeltaRecipient(session, message)) continue;
          if (supportsIncrementalMemberEvents(session)) {
            options.send(session.socket, memberMessage);
          } else {
            legacy.push(captureRoomRecipient(session));
          }
        }
        if (legacy.length) {
          sendFullState(
            legacy,
            await options.getRoomStateByCode(message.roomCode),
          );
        }

        options.logEvent?.(
          "room_event_consumed",
          {
            roomCode: message.roomCode,
            eventType: message.type,
            sourceInstanceId: message.sourceInstanceId,
            instanceId: options.instanceId ?? null,
            localSessionCount: localSessions.length,
            result: "ok",
          },
          { level: "debug" },
        );
        return;
      }

      // The room event bus uses a single global channel, so every node
      // receives every room's events. Resolving room state before checking
      // whether any local session actually wants it turned one broadcast into
      // one room-store read per node — O(nodes x message rate) of pure waste,
      // and a full network round trip each once a node is not co-located with
      // Redis. The member-delta branch above already defers its read lazily.
      // Deliver committed snapshots before starting any shared fallback read.
      // A slow/failed legacy lookup must not stall v7 recipients.
      const snapshot =
        message.type === "room_state_updated" ? message.snapshot : undefined;
      const recipients: RoomRecipient[] = [];
      for (const session of localSessions) {
        if (!isRoomEventRecipient(session, message.roomCode)) continue;
        if (
          !snapshot ||
          (session.protocolVersion ?? 1) < PLAYBACK_DELTA_PROTOCOL_VERSION
        ) {
          recipients.push(captureRoomRecipient(session));
          continue;
        }
        if (session.deliveryId !== snapshot.deliveryId) continue;
        options.send(session.socket, {
          type: "room:playback-updated",
          payload: withPlaybackAge(
            {
              roomCode: message.roomCode,
              roomVersion: snapshot.roomVersion,
              playback: snapshot.playback,
            },
            now(),
            session,
          ),
        });
      }

      if (recipients.length > 0) {
        const state =
          message.type === "room_deleted"
            ? {
                roomCode: message.roomCode,
                sharedVideo: null,
                playback: null,
                members: [],
              }
            : await options.getRoomStateByCode(message.roomCode);
        if (!state) {
          return;
        }

        sendFullState(recipients, state);
      }

      options.logEvent?.(
        "room_event_consumed",
        {
          roomCode: message.roomCode,
          eventType: message.type,
          sourceInstanceId: message.sourceInstanceId,
          instanceId: options.instanceId ?? null,
          localSessionCount: localSessions.length,
          result: "ok",
        },
        { level: "debug" },
      );
    } catch (error) {
      options.logEvent?.("room_event_consume_failed", {
        roomCode: message.roomCode,
        eventType: message.type,
        sourceInstanceId: message.sourceInstanceId,
        instanceId: options.instanceId ?? null,
        result: "error",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  return {
    async close() {
      await unsubscribe();
    },
  };
}
