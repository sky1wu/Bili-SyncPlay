import type { AnnouncementView } from "../shared/announcement";
import type { BackgroundToPopupMessage } from "../shared/messages";
import type { ContentNotification } from "./content-bus";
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
  notifyContentScripts: (read: ContentNotification) => Promise<void>;
}): PopupStateController {
  const popupPorts = new Set<chrome.runtime.Port>();

  function popupState(state = args.createState()) {
    return createPopupStateSnapshot({
      state,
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
    const state = args.createState();
    const snapshot = popupState(state);
    const owner = state.room.session.access(state.connection).member;
    broadcastPopupState(snapshot);
    const { roomCode, connected, memberId } = snapshot.payload;
    void args.notifyContentScripts(() => {
      const live = args.createState();
      const session = live.room.session;
      const status = session.view(live.connection);
      // An unrelated snapshot or clock sample does not supersede membership.
      if (
        session.access(live.connection).member !== owner ||
        status.connected !== connected ||
        status.roomCode !== roomCode
      )
        return null;
      return {
        type: "background:sync-status",
        payload: { roomCode, connected, memberId, rttMs: live.clock.rttMs },
      };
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
