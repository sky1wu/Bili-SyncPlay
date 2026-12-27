import type { BackgroundRuntimeState } from "./runtime-state";
import type { DebugLogEntry } from "../shared/messages";
import { resolvePersistedServerUrl } from "./server-url";
import type { PersistedBackgroundSnapshot } from "./storage-manager";

export async function bootstrapBackground(args: {
  state: BackgroundRuntimeState;
  loadPersistedBackgroundSnapshot: () => Promise<PersistedBackgroundSnapshot>;
  connect: () => void;
  log: (scope: DebugLogEntry["scope"], message: string) => void;
  broadcastPopupState: () => void;
  addTabRemovedListener: (listener: (tabId: number) => void) => void;
}): Promise<void> {
  const persisted = await args.loadPersistedBackgroundSnapshot();
  const { room, connection, settings } = args.state;
  room.session.restore(persisted);
  room.displayName = persisted.displayName;
  settings.pageShareButtonEnabled = persisted.pageShareButtonEnabled;

  const persistedServerUrl = resolvePersistedServerUrl(persisted.serverUrl);
  connection.serverUrl = persistedServerUrl.serverUrl;
  connection.lastError = persistedServerUrl.lastError;
  if (room.session.wantsConnection && persistedServerUrl.shouldAutoConnect) {
    args.connect();
  } else if (room.session.wantsConnection && persistedServerUrl.lastError) {
    args.log(
      "background",
      `Skipped reconnect because persisted server URL is invalid: ${connection.serverUrl}`,
    );
  }

  args.addTabRemovedListener((tabId) => {
    if (args.state.share.sharedTabId === tabId) {
      args.state.share.sharedTabId = null;
      args.log(
        "background",
        `Cleared shared tab binding for closed tab ${tabId}`,
      );
      args.broadcastPopupState();
    }
  });
}
