import {
  type ClientMessage,
  type ServerMessage,
} from "@bili-syncplay/protocol";
import type { BackgroundToContentMessage } from "../shared/messages";
import { normalizeSharedVideoUrl } from "../shared/url";
import { resetRoomLifecycleTransientState } from "./room-state";
import {
  toConnectionCheckUrl as buildConnectionCheckUrl,
  toHealthcheckUrl as buildHealthcheckUrl,
} from "./clock-sync";
import {
  applyActionBadge,
  createAnnouncementController,
} from "./announcement-controller";
import { registerBackgroundListeners } from "./chrome-runtime-bus";
import { notifyContentTabs } from "./content-bus";
import { bootstrapBackground } from "./bootstrap";
import { createClockController } from "./clock-controller";
import { createDiagnosticsController } from "./diagnostics-controller";
import { createPlaybackSequence } from "./playback-sequence";
import { createMessageController } from "./message-controller";
import { createOutgoingMessageController } from "./outgoing-message-controller";
import { executeFlushPendingShare } from "./room-manager";
import { createPopupStateController } from "./popup-state-controller";
import { createRoomSessionController } from "./room-session-controller";
import {
  BILIBILI_VIDEO_URL_PATTERNS,
  SHARE_TOAST_TTL_MS,
} from "./runtime-state";
import { createServerMessageController } from "./server-message-controller";
import { createServerUrlController } from "./server-url-controller";
import { resolveServerUrlOrDefault } from "./server-url";
import { createShareController } from "./share-controller";
import { createSocketController } from "./socket-controller";
import { createBackgroundStateStore } from "./state-store";
import { createRuntimeSyncController } from "./runtime-sync-controller";
import {
  loadPersistedBackgroundSnapshot,
  persistBackgroundProfile,
  persistBackgroundState,
} from "./storage-manager";
import { registerReconnectWatchdog } from "./reconnect-watchdog";
import { disconnectSocket as executeDisconnectSocket } from "./socket-lifecycle";
import { createTabController } from "./tab-controller";
import { t } from "../shared/i18n";
import {
  loadDismissedAnnouncementIds,
  saveDismissedAnnouncementIds,
} from "../shared/storage";

const normalizeUrl = normalizeSharedVideoUrl;
const stateStore = createBackgroundStateStore();
const connectionState = stateStore.getState().connection;
const roomSessionState = stateStore.getState().room;
const shareState = stateStore.getState().share;
const clockState = stateStore.getState().clock;
const diagnosticsState = stateStore.getState().diagnostics;
const settingsState = stateStore.getState().settings;
const diagnosticsController = createDiagnosticsController({
  diagnosticsState,
  roomSessionState,
  connectionState,
  onLog: () => {
    if (popupStateController?.hasPopupConnections()) {
      popupStateController.broadcastPopupState();
    }
  },
});
const backgroundLog = (message: string) =>
  diagnosticsController.log("background", message);
const serverLog = (message: string) =>
  diagnosticsController.log("server", message);
let outgoingMessageController: ReturnType<
  typeof createOutgoingMessageController
> | null = null;
let serverMessageController: ReturnType<
  typeof createServerMessageController
> | null = null;
const runtimeSyncController = createRuntimeSyncController({
  stateStore,
  connectionState,
  roomSessionState,
  shareState,
  clockState,
  diagnosticsState,
  persistBackgroundState,
});
outgoingMessageController = createOutgoingMessageController({
  connectionState,
  connect: () => socketController.connect(),
  log: backgroundLog,
  shouldLogOutgoingMessage: (messageType) =>
    diagnosticsController.shouldLogOutgoingMessage(messageType),
  normalizeUrl,
});
const tabController = createTabController({
  roomSessionState,
  shareState,
  log: (scope, message) => diagnosticsController.log(scope, message),
  normalizeUrl,
  bilibiliVideoUrlPatterns: BILIBILI_VIDEO_URL_PATTERNS,
});
const clockController = createClockController({
  connectionState,
  clockState,
  sendToServer,
  log: (scope, message) => diagnosticsController.log(scope, message),
});
const sequence = createPlaybackSequence();
const shareController = createShareController({
  nextSeq: sequence.next,
  connectionState,
  roomSessionState,
  shareState,
  log: (scope, message) => diagnosticsController.log(scope, message),
  sendToServer: (message) => sendToServer(message as ClientMessage),
  connect: () => socketController.connect(),
  persistState,
  notifyAll,
  rememberSharedSourceTab: (tabId, videoUrl) =>
    tabController.rememberSharedSourceTab(tabId, videoUrl),
});
const roomSessionController = createRoomSessionController({
  connectionState,
  roomSessionState,
  shareState,
  log: (scope, message) => diagnosticsController.log(scope, message),
  notifyAll,
  persistState,
  sendToServer,
  connect: () => socketController.connect(),
  disconnectSocket,
  canReuseSocketForJoin: () =>
    outgoingMessageController.canReuseSocketForJoin(),
  resetReconnectState: () => socketController.resetReconnectState(),
  resetRoomLifecycleTransientState: doResetRoomLifecycleTransientState,
  flushPendingShare,
  ensureSharedVideoOpen: () => tabController.ensureSharedVideoOpen(),
  notifyContentScripts,
  compensateRoomState: (state, anchorAtMs) =>
    clockController.compensateRoomState(state, anchorAtMs),
  markPlaybackArrival: clockController.markPlaybackArrival,
  clearPendingLocalShare: (reason) =>
    shareController.clearPendingLocalShare(reason),
  expirePendingLocalShareIfNeeded: () =>
    shareController.expirePendingLocalShareIfNeeded(),
  getActivePendingLocalShareUrl: () =>
    shareController.getActivePendingLocalShareUrl(),
  normalizeUrl,
  logServerError,
  shareToastTtlMs: SHARE_TOAST_TTL_MS,
});
const announcementController = createAnnouncementController({
  getRoomCode: () => roomSessionState.roomCode,
  // Normalized as the socket's URL is, so the two compare like for like.
  getServerUrl: () => resolveServerUrlOrDefault(connectionState.serverUrl),
  loadDismissedIds: loadDismissedAnnouncementIds,
  saveDismissedIds: saveDismissedAnnouncementIds,
  setBadge: (badge) => applyActionBadge(chrome.action, badge),
  notifyContentScripts: (announcement) => {
    void notifyContentScripts({
      type: "background:announcement",
      payload: { announcement },
    });
  },
  notifyAll,
  log: backgroundLog,
});
serverMessageController = createServerMessageController({
  log: serverLog,
  shouldLogIncomingMessage: (messageType) =>
    diagnosticsController.shouldLogIncomingMessage(messageType),
  consumePlayback: (playback) =>
    outgoingMessageController?.consumePlayback(playback),
  consumeRoomState: (roomState) => {
    outgoingMessageController?.consumeRoomState(roomState);
  },
  handleRoomSessionServerMessage: (message) =>
    roomSessionController.handleServerMessage(message),
  receiveAnnouncement: (announcement, sourceServerUrl) =>
    announcementController.receive(announcement, sourceServerUrl),
  updateClockOffset,
  notifyAll,
});
const socketController = createSocketController({
  connectionState,
  roomSessionState,
  log: (scope, message) => diagnosticsController.log(scope, message),
  logInvalidServerUrl,
  logConnectionProbeFailure,
  notifyAll,
  stopClockSyncTimer: () => clockController.stopClockSyncTimer(),
  syncClock: () => clockController.syncClock(),
  startClockSyncTimer: () => clockController.startClockSyncTimer(),
  clearPendingLocalShare: (reason) =>
    shareController.clearPendingLocalShare(reason),
  getPendingLocalShareGeneration: () => shareState.pendingLocalShareGeneration,
  sendJoinRequest: (...args) => roomSessionController.sendJoinRequest(...args),
  sendToServer,
  handleServerMessage,
  buildConnectionCheckUrl,
  buildHealthcheckUrl,
  onOpen: () => undefined,
  onSocketClosed: roomSessionController.onSocketClosed,
  onAdminSessionReset: (errorMessage) => {
    void roomSessionController.clearCurrentRoomContext(
      "socket closed by server",
      errorMessage,
    );
  },
  formatAdminSessionResetReason,
});
const serverUrlController = createServerUrlController({
  connectionState,
  roomSessionState,
  shareState,
  persistProfileState,
  notifyAll,
  connect: () => socketController.connect(),
  resetReconnectState: () => socketController.resetReconnectState(),
  stopClockSyncTimer: () => clockController.stopClockSyncTimer(),
  clearPendingLocalShare: (reason) =>
    shareController.clearPendingLocalShare(reason),
  log: (scope, message) => diagnosticsController.log(scope, message),
  logInvalidServerUrl,
});
const popupStateController = createPopupStateController({
  createState: () => runtimeSyncController.syncRuntimeStateStore(),
  getRetryInMs: () => socketController.getRetryInMs(),
  getAnnouncement: () => announcementController.getVisible(),
  notifyContentScripts,
  getSyncStatus: () => ({
    roomCode: roomSessionState.roomCode,
    connected: connectionState.connected,
    memberId: roomSessionState.memberId,
    rttMs: clockState.rttMs,
  }),
});
const messageController = createMessageController({
  nextSeq: sequence.next,
  connectionState,
  roomSessionState,
  settingsState,
  diagnosticsController,
  popupStateController,
  roomSessionController,
  shareController,
  tabController,
  clockController,
  socketController,
  announcementController,
  sendToServer,
  updateServerUrl,
  persistState,
  persistProfileState,
  notifyPageShareButtonSettings,
  notifyAll,
});

const BOOTSTRAP_PENDING_MESSAGE = "Extension is still initializing.";
const BOOTSTRAP_FAILED_MESSAGE =
  "Extension initialization failed. Reload the extension and try again.";
let bootstrapStatus: "pending" | "ready" | "failed" = "pending";

const bootstrapCompleted = bootstrap().catch((error) => {
  bootstrapStatus = "failed";
  connectionState.connected = false;
  connectionState.lastError = BOOTSTRAP_FAILED_MESSAGE;
  clockController.stopClockSyncTimer();
  shareController.clearPendingLocalShare("bootstrap failed");
  diagnosticsController.log(
    "background",
    `Bootstrap failed: ${formatBootstrapError(error)}`,
  );
  notifyAll();
});

async function bootstrap(): Promise<void> {
  // Before the session is restored and reconnects: the join's announcement
  // must not arrive ahead of the dismissals it is checked against.
  await sequence.reserve(chrome.storage.session);
  await announcementController.hydrate();
  await bootstrapBackground({
    state: {
      get roomCode() {
        return roomSessionState.roomCode;
      },
      set roomCode(value) {
        roomSessionState.roomCode = value;
      },
      get joinToken() {
        return roomSessionState.joinToken;
      },
      set joinToken(value) {
        roomSessionState.joinToken = value;
      },
      get memberToken() {
        return roomSessionState.memberToken;
      },
      set memberToken(value) {
        roomSessionState.memberToken = value;
      },
      get memberId() {
        return roomSessionState.memberId;
      },
      set memberId(value) {
        roomSessionState.memberId = value;
      },
      get displayName() {
        return roomSessionState.displayName;
      },
      set displayName(value) {
        roomSessionState.displayName = value;
      },
      get roomState() {
        return roomSessionState.roomState;
      },
      set roomState(value) {
        roomSessionState.roomState = value;
      },
      get serverUrl() {
        return connectionState.serverUrl;
      },
      set serverUrl(value) {
        connectionState.serverUrl = value;
      },
      get pageShareButtonEnabled() {
        return settingsState.pageShareButtonEnabled;
      },
      set pageShareButtonEnabled(value) {
        settingsState.pageShareButtonEnabled = value;
      },
      get lastError() {
        return connectionState.lastError;
      },
      set lastError(value) {
        connectionState.lastError = value;
      },
      get sharedTabId() {
        return shareState.sharedTabId;
      },
      set sharedTabId(value) {
        shareState.sharedTabId = value;
      },
    },
    loadPersistedBackgroundSnapshot,
    connect: () => {
      void socketController.connect();
    },
    log: (scope, message) => diagnosticsController.log(scope, message),
    broadcastPopupState: () => popupStateController.broadcastPopupState(),
    addTabRemovedListener: (listener) => {
      chrome.tabs.onRemoved.addListener(listener);
    },
  });
  bootstrapStatus = "ready";
}

function formatBootstrapError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function formatAdminSessionResetReason(reason: string): string {
  if (reason === "Admin kicked member") {
    return t("adminRemovedFromRoom");
  }
  if (reason === "Admin disconnected session") {
    return t("adminDisconnectedSession");
  }
  if (reason === "Admin closed room") {
    return t("adminClosedRoom");
  }
  return t("leftRoomWithReason", { reason });
}

function logInvalidServerUrl(context: string, invalidUrl: string): void {
  diagnosticsController.log(
    "background",
    `Invalid server URL (${context}): ${invalidUrl}`,
  );
}

function logConnectionProbeFailure(details: {
  stage: "connection-check" | "healthcheck" | "websocket";
  serverUrl: string;
  reason?: string | null;
  extensionOrigin?: string | null;
  readyState?: number | null;
}): void {
  const parts = [
    `Connection failure stage=${details.stage}`,
    `serverUrl=${details.serverUrl}`,
  ];
  if (details.reason) {
    parts.push(`reason=${details.reason}`);
  }
  if (details.extensionOrigin) {
    parts.push(`extensionOrigin=${details.extensionOrigin}`);
  }
  if (details.readyState !== undefined && details.readyState !== null) {
    parts.push(`readyState=${details.readyState}`);
  }
  diagnosticsController.log("background", parts.join(" "));
}

function logServerError(code: string, message: string): void {
  diagnosticsController.log(
    "server",
    `Received server error code=${code} message=${JSON.stringify(message)}`,
  );
}

function sendToServer(message: ClientMessage): void {
  outgoingMessageController?.sendToServer(message);
}

async function handleServerMessage(
  message: ServerMessage,
  sourceServerUrl: string,
): Promise<void> {
  await serverMessageController?.handleServerMessage(message, sourceServerUrl);
}

function updateClockOffset(
  clientSendTime: number,
  serverReceiveTime: number,
  serverSendTime: number,
): void {
  clockController.updateClockOffset(
    clientSendTime,
    serverReceiveTime,
    serverSendTime,
  );
}

function flushPendingShare(): void {
  executeFlushPendingShare({
    roomSessionState,
    connectionState,
    shareState,
    sendToServer,
  });
}

function disconnectSocket(): void {
  executeDisconnectSocket({
    connectionState,
    memberTokenState: roomSessionState,
    resetReconnectState: () => socketController.resetReconnectState(),
    stopClockSyncTimer: () => clockController.stopClockSyncTimer(),
    clearPendingLocalShare: (reason) =>
      shareController.clearPendingLocalShare(reason),
  });
}

function doResetRoomLifecycleTransientState(
  action: Parameters<typeof resetRoomLifecycleTransientState>[0],
  reason: string,
): void {
  resetRoomLifecycleTransientState(action, reason, {
    shareState,
    roomSessionState,
    log: (message) => diagnosticsController.log("background", message),
  });
}

async function notifyContentScripts(
  message: BackgroundToContentMessage,
): Promise<void> {
  await notifyContentTabs(message, BILIBILI_VIDEO_URL_PATTERNS);
}

async function notifyPageShareButtonSettings(): Promise<void> {
  await notifyContentScripts({
    type: "background:page-share-button-settings",
    payload: {
      enabled: settingsState.pageShareButtonEnabled,
    },
  });
}

function notifyAll(): void {
  announcementController.refresh();
  popupStateController.notifyAll();
}

async function persistState(): Promise<void> {
  await runtimeSyncController.persistState();
}

async function persistProfileState(): Promise<void> {
  await persistBackgroundProfile(runtimeSyncController.syncRuntimeStateStore());
}

async function updateServerUrl(nextServerUrl: string): Promise<void> {
  await serverUrlController.updateServerUrl(nextServerUrl);
}

registerBackgroundListeners({
  bootstrapCompleted,
  getBootstrapStatus: () => bootstrapStatus,
  bootstrapPendingMessage: BOOTSTRAP_PENDING_MESSAGE,
  bootstrapFailedMessage: BOOTSTRAP_FAILED_MESSAGE,
  popupStateController,
  messageController,
});

registerReconnectWatchdog({
  alarms: chrome.alarms,
  // While bootstrap is still pending it runs its own auto-connect for a
  // restored room session, so the watchdog only acts on a session that
  // finished bootstrapping but is offline.
  shouldReconnect: () =>
    bootstrapStatus === "ready" &&
    roomSessionState.roomCode !== null &&
    !connectionState.connected,
  connect: () => {
    void socketController.connect();
  },
  log: backgroundLog,
});
