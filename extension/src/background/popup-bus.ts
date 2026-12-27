import type { AnnouncementView } from "../shared/announcement";
import type { BackgroundPopupStateMessage } from "../shared/messages";
import {
  getRoomSessionView,
  type BackgroundRuntimeState,
} from "./runtime-state";

export function createPopupStateSnapshot(args: {
  state: BackgroundRuntimeState;
  retryInMs: number | null;
  announcement: AnnouncementView | null;
}): BackgroundPopupStateMessage {
  return {
    type: "background:state",
    payload: {
      ...getRoomSessionView(args.state.connection, args.state.room),
      joinToken: args.state.room.joinToken,
      displayName: args.state.room.displayName,
      serverUrl: args.state.connection.serverUrl,
      error: args.state.connection.lastError,
      pendingCreateRoom: args.state.room.pendingCreateRoom,
      pendingJoinRoomCode: args.state.room.pendingJoinRoomCode,
      retryInMs: args.retryInMs,
      retryAttempt: args.state.connection.reconnectAttempt,
      clockOffsetMs: args.state.clock.clockOffsetMs,
      rttMs: args.state.clock.rttMs,
      pageShareButtonEnabled: args.state.settings.pageShareButtonEnabled,
      announcement: args.announcement,
      logs: args.state.diagnostics.logs,
    },
  };
}
