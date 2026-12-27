import type { AnnouncementView } from "../shared/announcement";
import type {
  BackgroundToContentMessage,
  BackgroundToPopupMessage,
} from "../shared/messages";
import { createPopupStateSnapshot } from "./popup-bus";
import type { BackgroundRuntimeState } from "./runtime-state";

export interface PopupStateController {
  popupState(): BackgroundToPopupMessage;
  broadcastPopupState(): void;
  notifyAll(): void;
  hasPopupConnections(): boolean;
  attachPort(port: chrome.runtime.Port): void;
}

export function createPopupStateController(args: {
  createState: () => BackgroundRuntimeState;
  getRetryInMs: () => number | null;
  getAnnouncement: () => AnnouncementView | null;
  notifyContentScripts: (message: BackgroundToContentMessage) => Promise<void>;
}): PopupStateController {
  const popupPorts = new Set<chrome.runtime.Port>();

  function popupState() {
    return createPopupStateSnapshot({
      state: args.createState(),
      retryInMs: args.getRetryInMs(),
      announcement: args.getAnnouncement(),
    });
  }

  function broadcastPopupState(snapshot = popupState()): void {
    for (const port of popupPorts) {
      try {
        port.postMessage(snapshot);
      } catch {
        popupPorts.delete(port);
      }
    }
  }

  function notifyAll(): void {
    const snapshot = popupState();
    broadcastPopupState(snapshot);
    const { roomCode, connected, memberId, rttMs } = snapshot.payload;
    void args.notifyContentScripts({
      type: "background:sync-status",
      payload: { roomCode, connected, memberId, rttMs },
    });
  }

  function attachPort(port: chrome.runtime.Port): void {
    popupPorts.add(port);
    port.postMessage({
      type: "background:popup-connected",
      payload: {
        connectedAt: Date.now(),
      },
    } satisfies BackgroundToPopupMessage);
    port.postMessage(popupState());

    port.onDisconnect.addListener(() => {
      popupPorts.delete(port);
    });
  }

  return {
    popupState,
    broadcastPopupState,
    notifyAll,
    hasPopupConnections: () => popupPorts.size > 0,
    attachPort,
  };
}
