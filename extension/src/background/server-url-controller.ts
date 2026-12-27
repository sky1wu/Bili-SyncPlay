import { DEFAULT_SERVER_URL } from "./runtime-state";
import type {
  ConnectionState,
  RoomSessionState,
  ShareState,
} from "./runtime-state";
import { canResumeRoomAt, validateServerUrl } from "./server-url";
import { retireSocket } from "./socket-lifecycle";
import { shouldClearPendingLocalShareOnServerUrlChange } from "./room-state";

export function createServerUrlController(args: {
  connectionState: ConnectionState;
  roomSessionState: RoomSessionState;
  shareState: ShareState;
  persistProfileState: () => Promise<void>;
  notifyAll: () => void;
  connect: () => Promise<void>;
  resetReconnectState: () => void;
  onSocketClosed: () => void;
  clearCurrentRoomContext: (reason: string) => Promise<void>;
  stopClockSyncTimer: () => void;
  clearPendingLocalShare: (reason: string) => void;
  log: (scope: "background", message: string) => void;
  logInvalidServerUrl: (context: string, invalidUrl: string) => void;
}) {
  return {
    async updateServerUrl(nextServerUrl: string): Promise<void> {
      const serverUrlResult = validateServerUrl(nextServerUrl);
      if ("message" in serverUrlResult) {
        args.connectionState.lastError = serverUrlResult.message;
        args.logInvalidServerUrl(
          "update-server-url",
          nextServerUrl.trim() || DEFAULT_SERVER_URL,
        );
        args.notifyAll();
        return;
      }

      const normalized = serverUrlResult.normalizedUrl;
      if (normalized === args.connectionState.serverUrl) {
        return;
      }

      if (
        shouldClearPendingLocalShareOnServerUrlChange({
          currentServerUrl: args.connectionState.serverUrl,
          nextServerUrl: normalized,
          pendingLocalShareExpiresAt:
            args.shareState.pendingLocalShareExpiresAt,
        })
      ) {
        args.clearPendingLocalShare("server URL changed");
      }

      // Retire the old server's pending probe, handshake and backoff before
      // yielding to storage, even if its socket has not opened yet.
      const resume = canResumeRoomAt(
        args.connectionState.serverUrl,
        normalized,
      );
      args.resetReconnectState();
      retireSocket(args);
      const { connectEpoch } = args.connectionState;
      args.connectionState.serverUrl = normalized;
      args.connectionState.lastError = null;
      if (resume) {
        args.onSocketClosed();
      } else {
        // Clear the old session synchronously, then persist its removal
        // before publishing the new address to the next worker startup.
        await args.clearCurrentRoomContext("server endpoint changed");
        if (args.connectionState.serverUrl !== normalized) return;
      }
      await args.persistProfileState();
      if (args.connectionState.connectEpoch !== connectEpoch) return;
      args.log(
        "background",
        `Server URL updated to ${args.connectionState.serverUrl}`,
      );

      if (
        args.roomSessionState.roomCode ||
        args.roomSessionState.pendingCreateRoom
      ) {
        await args.connect();
      }
      args.notifyAll();
    },
  };
}
