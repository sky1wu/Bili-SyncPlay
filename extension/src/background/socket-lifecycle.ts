import type { ConnectionState } from "./runtime-state";

type SocketState = Pick<
  ConnectionState,
  "socket" | "connected" | "connectEpoch" | "connectProbe"
>;

export function disconnectSocket(args: {
  connectionState: SocketState;
  memberTokenState: { memberToken: string | null };
  resetReconnectState: () => void;
  stopClockSyncTimer: () => void;
  clearPendingLocalShare: (reason: string) => void;
}): void {
  args.resetReconnectState();
  args.clearPendingLocalShare("socket disconnected");
  args.memberTokenState.memberToken = null;
  retireSocket(args);
}

// Retire only the transport. A failed automatic rejoin or a server URL change
// must invalidate late handlers and probes without losing the stored identity.
export function retireSocket(
  args: {
    connectionState: SocketState;
    stopClockSyncTimer: () => void;
  },
  alreadyClosed?: WebSocket,
): void {
  args.stopClockSyncTimer();
  const state = args.connectionState;
  state.connectEpoch += 1;
  state.connectProbe = null;
  const socket = state.socket;
  state.socket = null;
  state.connected = false;
  if (socket && socket !== alreadyClosed) socket.close();
}
