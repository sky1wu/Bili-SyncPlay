import { createRoomState } from "./sync-controller-fixture";
import { seedSession } from "./room-session-fixture";
import { RoomSession } from "../src/background/room-session";
import type { AnnouncementView } from "../src/shared/announcement";
import assert from "node:assert/strict";
import test from "node:test";
import { installMonotonicTimers } from "./clock-stubs";
import { createRoomRefreshController } from "../src/background/room-refresh-controller";
import { createPlaybackSequence } from "../src/background/playback-sequence";
import { createMessageController } from "../src/background/message-controller";
import type { RoomState } from "@bili-syncplay/protocol";
import {
  isShareContextResponse,
  isShareCurrentVideoResponse,
} from "../src/shared/messages";

// Node < 22 has no global WebSocket; production `isSocketWritable` reads
// `WebSocket.OPEN`. Provide the readyState statics so these unit tests run on
// any Node (CI pins Node 22 via .nvmrc, where it is already present).
if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === "undefined") {
  (globalThis as { WebSocket?: unknown }).WebSocket = {
    CONNECTING: 0,
    OPEN: 1,
    CLOSING: 2,
    CLOSED: 3,
  };
}

/**
 * chrome.tabs.Tab 有十余个必填字段,但消息路由只读取 id / url;
 * 用一个集中的构造器承担这层收窄,避免每个用例各自强转。
 */
function createSender(tab: {
  id: number;
  url?: string;
}): chrome.runtime.MessageSender {
  return { tab: tab as chrome.tabs.Tab };
}

function createControllerHarness(
  overrides: {
    connectionState?: {
      connected: boolean;
      lastError: string | null;
      socket?: WebSocket | null;
    };
    roomSessionState?: {
      roomCode: string | null;
      memberToken: string | null;
      memberId: string | null;
      displayName: string | null;
      roomState: RoomState | null;
      phase?: "awaiting-snapshot";
    };
    settingsState?: {
      pageShareButtonEnabled: boolean;
    };
    announcementController?: {
      getVisible(): AnnouncementView | null;
      dismiss(id: string): Promise<void>;
    };
    isActiveSharedTab?: boolean;
    isRememberedSharedSourceTab?: boolean;
    canReclaimSharedSourceTab?: boolean;
    reclaimSharedSourceTabIfUnclaimed?: boolean;
    tabVideoPayloadResult?: {
      ok: boolean;
      payload: {
        video: {
          videoId: string;
          url: string;
          title: string;
        };
        playback: null;
      } | null;
      tabId: number | null;
      error?: string;
    };
    queueOrSendSharedVideoResult?: { ok: true } | { ok: false; error: string };
    onReadTabPayload?: () => void;
    hasActivePendingLocalShare?: boolean;
    hasActivePendingManualShare?: boolean;
    activePendingLocalShareUrl?: string | null;
  } = {},
) {
  const calls = {
    createRoom: 0,
    joinRoom: [] as Array<{ roomCode: string; joinToken: string }>,
    leaveRoom: 0,
    popupLogs: [] as string[],
    contentLogs: [] as string[],
    connect: 0,
    sendToServer: [] as unknown[],
    persistState: 0,
    persistProfileState: 0,
    notifyPageShareButtonSettings: 0,
    notifyAll: 0,
    queueOrSendSharedVideo: [] as Array<{
      payload: unknown;
      tabId: number | null;
    }>,
    queueOrSendSharedVideoAutoFlags: [] as boolean[],
    getVideoPayloadFromTab: [] as Array<
      Pick<chrome.tabs.Tab, "id" | "url"> | null | undefined
    >,
    openSharedVideoFromPopup: 0,
    updateServerUrl: [] as string[],
    reclaimSharedSourceTab: [] as Array<number | undefined>,
  };
  const connectionStateInput = overrides.connectionState ?? {
    connected: true,
    lastError: null,
  };
  // The message controller now gates auto-share defers on the live socket being
  // writable, not just `connected`. Default an undeclared socket from
  // `connected` (OPEN when online, none when offline) so existing tests keep
  // their intent; tests exercising the CLOSING micro-window pass an explicit
  // socket with a non-OPEN `readyState`.
  const connectionState = {
    socketGeneration: 1,
    connected: connectionStateInput.connected,
    lastError: connectionStateInput.lastError,
    socket:
      connectionStateInput.socket !== undefined
        ? connectionStateInput.socket
        : connectionStateInput.connected
          ? ({ readyState: WebSocket.OPEN } as WebSocket)
          : null,
  };
  const stored = overrides.roomSessionState ?? {
    roomCode: "ROOM01",
    memberToken: "member-token-1",
    memberId: "member-1",
    displayName: "Alice",
    roomState: {
      roomCode: "ROOM01",
      sharedVideo: null,
      playback: null,
      members: [],
    },
  };
  const roomSessionState = {
    displayName: stored.displayName,
    session: new RoomSession(),
  };
  if (stored.roomCode) {
    seedSession(roomSessionState.session, {
      roomCode: stored.roomCode,
      memberToken: stored.memberToken,
      memberId: stored.memberId ?? undefined,
      roomState: stored.roomState,
      phase: stored.phase,
      socketGeneration: connectionState.socketGeneration,
    });
  }
  const popupState = { ok: true, roomCode: stored.roomCode };
  const settingsState = overrides.settingsState ?? {
    pageShareButtonEnabled: true,
  };

  let seq = 100;
  const roomRefresh = createRoomRefreshController({
    connectionState,
    roomSessionState,
    sendToServer: (message) => calls.sendToServer.push(message),
  });
  const controller = createMessageController({
    requestRoomRefresh: roomRefresh.requestRead,
    nextSeq: () => ++seq,
    announcementController: overrides.announcementController ?? {
      getVisible: () => null,
      async dismiss() {},
    },
    connectionState,
    roomSessionState,
    settingsState,
    diagnosticsController: {
      log(scope, message) {
        if (scope === "popup") {
          calls.popupLogs.push(message);
          return;
        }
        calls.contentLogs.push(message);
      },
      maybeLogPopupStateRequest() {},
      formatContentSource() {
        return "tab:123";
      },
    },
    popupStateController: {
      popupState() {
        return popupState;
      },
    },
    roomSessionController: {
      async requestCreateRoom() {
        calls.createRoom += 1;
      },
      async requestJoinRoom(roomCode, joinToken) {
        calls.joinRoom.push({ roomCode, joinToken });
      },
      async requestLeaveRoom() {
        calls.leaveRoom += 1;
      },
    },
    shareController: {
      async requestManualShare(readVideo, validate) {
        const response = await readVideo();
        const error = response.payload && validate?.(response.payload.video);
        if (error) return { ok: false, error };
        const result =
          response.ok && response.payload
            ? await this.queueOrSendSharedVideo(
                response.payload,
                response.tabId,
              )
            : { ok: false as const, error: response.error ?? "read failed" };
        if (!result.ok) connectionState.lastError = result.error;
        calls.notifyAll++;
        return result;
      },
      async getActiveVideoPayload() {
        overrides.onReadTabPayload?.();
        return {
          ok: true,
          payload: {
            video: {
              videoId: "BV1xx411c7mD",
              url: "https://www.bilibili.com/video/BV1xx411c7mD",
              title: "Video",
            },
            playback: null,
          },
          tabId: 123,
        };
      },
      async getVideoPayloadFromTab(tab) {
        calls.getVideoPayloadFromTab.push(tab);
        // Lets a test simulate room state changing during this await (the real
        // implementation yields the event loop here).
        overrides.onReadTabPayload?.();
        if (overrides.tabVideoPayloadResult) {
          return overrides.tabVideoPayloadResult;
        }
        return {
          ok: true,
          payload: {
            video: {
              videoId: "BV199W9zEEcH",
              url: "https://www.bilibili.com/video/BV199W9zEEcH",
              title: "New Video",
            },
            playback: {
              url: "https://www.bilibili.com/video/BV199W9zEEcH",
              playState: "playing",
              currentTime: 0,
              playbackRate: 1,
              actorId: "member-1",
              seq: 1,
              serverTime: 1_000,
              updatedAt: 1_000,
            },
          },
          tabId: tab?.id ?? null,
        };
      },
      async queueOrSendSharedVideo(payload, tabId, isAutoShare) {
        calls.queueOrSendSharedVideo.push({ payload, tabId });
        calls.queueOrSendSharedVideoAutoFlags.push(isAutoShare ?? false);
        return overrides.queueOrSendSharedVideoResult ?? { ok: true };
      },
      hasActivePendingLocalShare() {
        return overrides.hasActivePendingLocalShare ?? false;
      },
      hasActivePendingManualShare() {
        return overrides.hasActivePendingManualShare ?? false;
      },
      getActivePendingLocalShareUrl() {
        return overrides.activePendingLocalShareUrl ?? null;
      },
    },
    tabController: {
      async openSharedVideoFromPopup() {
        calls.openSharedVideoFromPopup += 1;
      },
      isActiveSharedTab() {
        return overrides.isActiveSharedTab ?? true;
      },
      isRememberedSharedSourceTab() {
        return overrides.isRememberedSharedSourceTab ?? false;
      },
      canReclaimSharedSourceTab() {
        return overrides.canReclaimSharedSourceTab ?? false;
      },
      reclaimSharedSourceTabIfUnclaimed(tabId?: number) {
        calls.reclaimSharedSourceTab.push(tabId);
        return overrides.reclaimSharedSourceTabIfUnclaimed ?? false;
      },
    },
    clockController: {
      compensateRoomState(state) {
        return {
          ...state,
          playback: state.playback
            ? { ...state.playback, currentTime: state.playback.currentTime + 1 }
            : null,
        };
      },
    },
    socketController: {
      async connect() {
        calls.connect += 1;
      },
    },
    sendToServer(message) {
      calls.sendToServer.push(message);
    },
    async updateServerUrl(serverUrl) {
      calls.updateServerUrl.push(serverUrl);
    },
    async persistState() {
      calls.persistState += 1;
    },
    async persistProfileState() {
      calls.persistProfileState += 1;
    },
    async notifyPageShareButtonSettings() {
      calls.notifyPageShareButtonSettings += 1;
    },
    notifyAll() {
      calls.notifyAll += 1;
    },
  });

  return {
    controller,
    calls,
    roomRefresh,
    connectionState,
    roomSessionState,
    popupState,
    settingsState,
    syncRequests: () =>
      calls.sendToServer.filter(
        (message) => (message as { type?: string }).type === "sync:request",
      ),
  };
}

test("message controller returns the popup snapshot after the join completes regardless of connectivity", async () => {
  const connectedHarness = createControllerHarness();
  let connectedResponse: unknown;
  await connectedHarness.controller.handleRuntimeMessage(
    {
      type: "popup:join-room",
      roomCode: "ROOM99",
      joinToken: "join-token-99",
    },
    {},
    (response) => {
      connectedResponse = response;
    },
  );

  assert.deepEqual(connectedHarness.calls.joinRoom, [
    { roomCode: "ROOM99", joinToken: "join-token-99" },
  ]);
  assert.deepEqual(connectedResponse, connectedHarness.popupState);

  const disconnectedHarness = createControllerHarness({
    connectionState: { connected: false, lastError: null },
  });
  let disconnectedResponse: unknown;
  await disconnectedHarness.controller.handleRuntimeMessage(
    {
      type: "popup:join-room",
      roomCode: "ROOM42",
      joinToken: "join-token-42",
    },
    {},
    (response) => {
      disconnectedResponse = response;
    },
  );

  assert.deepEqual(disconnectedHarness.calls.joinRoom, [
    { roomCode: "ROOM42", joinToken: "join-token-42" },
  ]);
  assert.deepEqual(disconnectedResponse, disconnectedHarness.popupState);
});

test("message controller reconnects on popup:get-state when room context exists but socket is offline", async () => {
  const harness = createControllerHarness({
    connectionState: { connected: false, lastError: null },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    { type: "popup:get-state" },
    {},
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.equal(harness.calls.connect, 1);
  assert.deepEqual(response, harness.popupState);
});

test("message controller updates the page share button setting from popup", async () => {
  const harness = createControllerHarness();
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    { type: "popup:set-page-share-button-enabled", enabled: false },
    {},
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.equal(harness.settingsState.pageShareButtonEnabled, false);
  assert.equal(harness.calls.persistProfileState, 1);
  assert.equal(harness.calls.notifyAll, 1);
  assert.equal(harness.calls.notifyPageShareButtonSettings, 1);
  assert.deepEqual(response, harness.popupState);
});

test("message controller returns the page share button setting to content", async () => {
  const harness = createControllerHarness({
    settingsState: { pageShareButtonEnabled: false },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    { type: "content:get-page-share-button-settings" },
    {},
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(response, { ok: true, enabled: false });
});

test("message controller updates the page share button setting from content", async () => {
  const harness = createControllerHarness();
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    { type: "content:set-page-share-button-enabled", enabled: false },
    {},
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.equal(harness.settingsState.pageShareButtonEnabled, false);
  assert.equal(harness.calls.persistProfileState, 1);
  assert.equal(harness.calls.notifyAll, 1);
  assert.equal(harness.calls.notifyPageShareButtonSettings, 1);
  assert.deepEqual(response, { ok: true, enabled: false });
});

test("message controller returns share context for content page actions", async () => {
  const sharedVideo = {
    videoId: "BV199W9zEEcH",
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
    title: "Shared Video",
    sharedByMemberId: "member-88",
    sharedByDisplayName: "Alice",
  };
  const harness = createControllerHarness({
    roomSessionState: {
      roomCode: "ROOM88",
      memberToken: "member-token-88",
      memberId: "member-88",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM88",
        sharedVideo,
        playback: null,
        members: [
          { id: "member-88", name: "Alice" },
          { id: "member-99", name: "Bob" },
        ],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    { type: "content:get-share-context" },
    createSender({ id: 456 }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(response, {
    ok: true,
    roomCode: "ROOM88",
    memberCount: 2,
    sharedVideo: {
      videoId: "BV199W9zEEcH",
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
      title: "Shared Video",
    },
  });
});

const confirmation = {
  roomCode: "ROOM01",
  previousUrl: null,
  videoUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
};

test("a late popup tab read cannot overwrite a new room's error", async () => {
  const h = createControllerHarness({
    onReadTabPayload() {
      seedSession(h.roomSessionState.session, {
        roomCode: "ROOM02",
        socketGeneration: 1,
      });
      h.connectionState.lastError = "new room error";
    },
  });
  await h.controller.handleRuntimeMessage(
    { type: "popup:get-active-video" },
    {},
    (response) => {
      assert.partialDeepStrictEqual(response, { ok: false, payload: null });
    },
  );
  assert.equal(h.connectionState.lastError, "new room error");
  assert.equal(h.calls.notifyAll, 0);
});

test("manual share refuses an unknown room before and after room:joined", async () => {
  const h = createControllerHarness();
  for (const phase of ["rejoining", "awaiting-snapshot"] as const) {
    seedSession(h.roomSessionState.session, { phase, socketGeneration: 1 });
    for (const type of [
      "popup:share-current-video",
      "content:share-current-video",
    ] as const) {
      await h.controller.handleRuntimeMessage(
        { type, confirmation },
        createSender({ id: 1 }),
        (result) =>
          assert.ok(
            isShareCurrentVideoResponse(result) && !result.ok && result.error,
          ),
      );
    }
  }
  assert.equal(h.calls.getVideoPayloadFromTab.length, 0);
  assert.equal(h.calls.queueOrSendSharedVideo.length, 0);
});

test("manual share cannot override a different room or video after confirmation", async () => {
  for (const change of [
    "room",
    "video",
    "rejoin",
    "socket",
    "target",
  ] as const) {
    const h = createControllerHarness({
      onReadTabPayload: () => {
        const room = h.roomSessionState;
        if (change === "rejoin") room.session.disconnected();
        if (change === "socket") h.connectionState.socketGeneration++;
        if (change === "room")
          seedSession(room.session, {
            roomCode: "ROOM02",
            socketGeneration: 1,
          });
        if (change === "video" && room.session.cache)
          room.session.cache.sharedVideo = {
            url: "https://www.bilibili.com/video/BV1xx411c7mD",
            videoId: "BV1xx411c7mD",
            title: "Other",
          };
      },
    });
    await h.controller.handleRuntimeMessage(
      {
        type: "content:share-current-video",
        confirmation:
          change === "target"
            ? {
                ...confirmation,
                videoUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
              }
            : confirmation,
      },
      createSender({ id: 1 }),
      (result) => assert.partialDeepStrictEqual(result, { ok: false }),
    );
    assert.equal(h.calls.queueOrSendSharedVideo.length, 0, change);
  }
});

test("message controller shares content page video by reading the sender tab", async () => {
  const harness = createControllerHarness();
  let response: unknown;
  const senderTab = {
    id: 456,
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
  };

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:share-current-video",
      confirmation,
    },
    createSender(senderTab),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(harness.calls.getVideoPayloadFromTab, [senderTab]);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, [
    {
      payload: {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: {
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          playState: "playing",
          currentTime: 0,
          playbackRate: 1,
          actorId: "member-1",
          seq: 1,
          serverTime: 1_000,
          updatedAt: 1_000,
        },
      },
      tabId: 456,
    },
  ]);
  assert.equal(harness.calls.persistState, 1);
  assert.equal(harness.calls.notifyAll, 1);
  assert.deepEqual(response, { ok: true });
});

test("message controller reports content page share read failures", async () => {
  const harness = createControllerHarness({
    tabVideoPayloadResult: {
      ok: false,
      payload: null,
      tabId: 456,
      error: "无法读取当前视频。",
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:share-current-video",
      confirmation,
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.equal(harness.connectionState.lastError, "无法读取当前视频。");
  assert.equal(harness.calls.persistState, 0);
  assert.equal(harness.calls.notifyAll, 1);
  assert.deepEqual(response, {
    ok: false,
    error: "无法读取当前视频。",
  });
});

test("message controller reports content page share send failures", async () => {
  const harness = createControllerHarness({
    queueOrSendSharedVideoResult: {
      ok: false,
      error: "成员令牌缺失，请重新加入房间。",
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:share-current-video",
      confirmation,
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.equal(
    harness.connectionState.lastError,
    "成员令牌缺失，请重新加入房间。",
  );
  assert.equal(harness.calls.queueOrSendSharedVideo.length, 1);
  assert.equal(harness.calls.persistState, 0);
  assert.equal(harness.calls.notifyAll, 1);
  assert.deepEqual(response, {
    ok: false,
    error: "成员令牌缺失，请重新加入房间。",
  });
});

test("message controller auto-shares the next video from the original sharer's source tab", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;
  const senderTab = {
    id: 456,
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
  };

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender(senderTab),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(harness.calls.getVideoPayloadFromTab, [senderTab]);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, [
    {
      payload: {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: {
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          playState: "playing",
          currentTime: 0,
          playbackRate: 1,
          actorId: "member-1",
          seq: 1,
          serverTime: 1_000,
          updatedAt: 1_000,
        },
      },
      tabId: 456,
    },
  ]);
  assert.equal(harness.calls.persistState, 1);
  assert.equal(harness.calls.notifyAll, 1);
  assert.deepEqual(response, { ok: true });
});

test("message controller defers a chained auto-share until the previous share is confirmed", async () => {
  // Chained autoplay A→B→C outran the room round-trip: the room is still on A
  // (shared by us), this auto-share is scheduled from B (`previousSharedUrl`),
  // and B is the video we just shared but whose `room:state` has not returned
  // yet (still the active pending local-share marker). The handler must defer
  // (retryable, no budget consumed) instead of skipping, so C is re-sent once B
  // confirms — rather than being lost, stranding the room behind the sharer.
  const sharedVideoA = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Video A",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    activePendingLocalShareUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo: sharedVideoA,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        // Scheduled from B (the in-flight share), advancing to C.
        previousSharedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV1aa411c7zz",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV1aa411c7zz",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // Deferred: no tab read, no share, retry expected.
  assert.deepEqual(response, { ok: false, deferred: true });
  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
});

test("message controller skips a chained auto-share when the room genuinely moved on", async () => {
  // The room is on A (shared by us) but our in-flight marker is for a different
  // video than `previousSharedUrl` (B), so the room has not simply lagged behind
  // our share of B — it moved on for another reason. Skip rather than defer.
  const sharedVideoA = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Video A",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    activePendingLocalShareUrl: "https://www.bilibili.com/video/BV1zz411c7qq",
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo: sharedVideoA,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV1aa411c7zz",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV1aa411c7zz",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(response, { ok: true });
  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
});

test("message controller re-claims the shared source tab after a worker restart lost the binding", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    // The MV3 worker restarted: the source-tab binding is lost so the sender is
    // not yet remembered, but it can be re-claimed since the sender is the
    // sharer and the room is still on the scheduled video.
    isRememberedSharedSourceTab: false,
    canReclaimSharedSourceTab: true,
    reclaimSharedSourceTabIfUnclaimed: true,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;
  const senderTab = {
    id: 456,
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
  };

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender(senderTab),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // The re-claimed source tab is allowed to advance the room, and the binding is
  // only claimed after the tab payload validated against the scheduled target.
  assert.deepEqual(harness.calls.getVideoPayloadFromTab, [senderTab]);
  assert.deepEqual(harness.calls.reclaimSharedSourceTab, [senderTab.id]);
  assert.equal(harness.calls.queueOrSendSharedVideo.length, 1);
  assert.deepEqual(response, { ok: true });
});

test("message controller does not claim the source tab when the auto-share payload fails to validate", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    // Worker restart lost the binding (re-claimable), but the page bridge still
    // resolves the previous episode mid-SPA — the binding must NOT be claimed by
    // this not-yet-validated tab, or the real source tab could never re-claim it.
    isRememberedSharedSourceTab: false,
    canReclaimSharedSourceTab: true,
    reclaimSharedSourceTabIfUnclaimed: true,
    tabVideoPayloadResult: {
      ok: true,
      payload: {
        video: {
          videoId: "BV1xx411c7mD",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          title: "Old Video",
        },
        playback: null,
      },
      tabId: 456,
    },
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // Payload resolved the previous video, not the scheduled target: report a
  // retryable failure and leave the binding unclaimed.
  assert.deepEqual(harness.calls.reclaimSharedSourceTab, []);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.deepEqual(response, { ok: false });
});

test("message controller skips auto-share when the source tab binding was claimed during the tab read", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    // Worker restart left the binding free when the handler admitted this tab
    // (canReclaim=true), but during the getVideoPayloadFromTab await the genuine
    // source tab sent a playback update and bound sharedTabId — so the deferred
    // re-claim now fails.
    isRememberedSharedSourceTab: false,
    canReclaimSharedSourceTab: true,
    reclaimSharedSourceTabIfUnclaimed: false,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // The tab read happened and the re-claim was attempted, but it lost the race.
  // The share must NOT be sent: queueOrSendSharedVideo would re-remember the
  // binding with this stale/non-source tab and advance the room in the sharer's
  // name from a tab that has lost its eligibility.
  assert.deepEqual(harness.calls.getVideoPayloadFromTab.length, 1);
  assert.deepEqual(harness.calls.reclaimSharedSourceTab, [456]);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.deepEqual(response, { ok: true });
});

test("message controller treats a next video with no readable playback as retryable", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    // The SPA resolved the next video's URL but its new <video> element is not
    // bound yet, so the content side reports no playback.
    tabVideoPayloadResult: {
      ok: true,
      payload: {
        video: {
          videoId: "BV199W9zEEcH",
          url: "https://www.bilibili.com/video/BV199W9zEEcH",
          title: "New Video",
        },
        playback: null,
      },
      tabId: 456,
    },
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // Sharing now would advance the room to a paused@0 backfill; instead report a
  // retryable failure so the content controller retries once playback is readable.
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.deepEqual(response, { ok: false });
});

test("message controller skips auto-share when a manual share is awaiting confirmation", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    // The user just made an explicit share that is still awaiting server
    // confirmation; roomState.sharedVideo still holds the previous video.
    hasActivePendingLocalShare: true,
    hasActivePendingManualShare: true,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // The auto-share must not overwrite the unconfirmed manual share.
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.deepEqual(response, { ok: true });
});

test("message controller advances chained autoplay past its own in-flight auto-share", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Video A",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    // Our OWN previous auto-share (B) is still awaiting confirmation — a pending
    // local share exists, but it is NOT a manual share. The chain must advance.
    hasActivePendingLocalShare: true,
    hasActivePendingManualShare: false,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // It must NOT skip: the next video is shared, flagged as an auto-share so the
  // following chain step recognises it as its own in-flight share too.
  assert.equal(harness.calls.queueOrSendSharedVideo.length, 1);
  assert.deepEqual(harness.calls.queueOrSendSharedVideoAutoFlags, [true]);
  assert.deepEqual(response, { ok: true });
});

test("message controller defers auto-share when the socket drops while validating", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    connectionState: { connected: true, lastError: null },
    isRememberedSharedSourceTab: true,
    // The socket drops mid-validation, while the handler is awaiting the tab read.
    onReadTabPayload: () => {
      harness.connectionState.connected = false;
    },
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // queueOrSendSharedVideo would take its offline branch and store a pending
  // share that flushes on reconnect before fresh room state. Defer instead.
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.deepEqual(response, { ok: false, deferred: true });
});

test("message controller defers auto-share during the socket CLOSING micro-window", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    // `connected` still reads true because the socket's close event has not
    // dispatched yet, but the socket is already CLOSING and cannot be written.
    connectionState: {
      connected: true,
      lastError: null,
      socket: { readyState: WebSocket.CLOSING } as WebSocket,
    },
    isRememberedSharedSourceTab: true,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // The auto-share must defer (retryable) rather than fall through to the
  // offline queue, which would flush before fresh room state on reconnect and
  // clobber whatever another member shared during the disconnect. The tab is
  // never even read since the first guard defers up front.
  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.deepEqual(response, { ok: false, deferred: true });
});

test("message controller skips auto-share when another member re-shared the same URL during the tab read", async () => {
  let response: unknown;

  // While reading the tab, another member re-shares the SAME URL: the URL is
  // unchanged but ownership moves to member-2, so this stale autoplay must not
  // overwrite the new sharer's control.
  const racingHarness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    onReadTabPayload: () => {
      if (racingHarness.roomSessionState.session.cache?.sharedVideo) {
        racingHarness.roomSessionState.session.cache.sharedVideo.sharedByMemberId =
          "member-2";
      }
    },
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo: {
          videoId: "BV1xx411c7mD",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          title: "Old Video",
          sharedByMemberId: "member-1",
        },
        playback: null,
        members: [
          { id: "member-1", name: "Alice" },
          { id: "member-2", name: "Bob" },
        ],
      },
    },
  });

  await racingHarness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // The tab was read, but the post-await ownership re-check fails, so the share
  // is dropped without clobbering the new sharer.
  assert.equal(racingHarness.calls.getVideoPayloadFromTab.length, 1);
  assert.deepEqual(racingHarness.calls.queueOrSendSharedVideo, []);
  assert.deepEqual(response, { ok: true });
});

test("message controller skips auto-share next video from non-sharers", async () => {
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo: {
          videoId: "BV1xx411c7mD",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          title: "Old Video",
          sharedByMemberId: "member-2",
        },
        playback: null,
        members: [
          { id: "member-1", name: "Alice" },
          { id: "member-2", name: "Bob" },
        ],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 456,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.equal(harness.calls.persistState, 0);
  assert.deepEqual(response, { ok: true });
});

test("message controller skips auto-share next video from other tabs", async () => {
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: false,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo: {
          videoId: "BV1xx411c7mD",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          title: "Old Video",
          sharedByMemberId: "member-1",
        },
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender({
      id: 789,
      url: "https://www.bilibili.com/video/BV199W9zEEcH",
    }),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.equal(harness.calls.persistState, 0);
  assert.deepEqual(response, { ok: true });
});

test("message controller reports a retryable failure when the page bridge still resolves the previous shared video", async () => {
  const senderTab = {
    id: 456,
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
  };
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    tabVideoPayloadResult: {
      ok: true,
      payload: {
        video: {
          videoId: "BV1xx411c7mD",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          title: "Old Video",
        },
        playback: null,
      },
      tabId: senderTab.id,
    },
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo: {
          videoId: "BV1xx411c7mD",
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          title: "Old Video",
          sharedByMemberId: "member-1",
        },
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender(senderTab),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // The page bridge still resolves the previous shared video mid-SPA, so
  // sharing it would be a no-op while the sharer has advanced. The room must
  // learn this is retryable rather than treating the stale resolution as done.
  assert.deepEqual(harness.calls.getVideoPayloadFromTab, [senderTab]);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.equal(harness.calls.persistState, 0);
  assert.deepEqual(response, { ok: false });
});

test("message controller defers auto-share next video with a retryable failure while the sharer is offline", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    connectionState: { connected: false, lastError: null },
    isRememberedSharedSourceTab: true,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  const senderTab = {
    id: 456,
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
  };
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender(senderTab),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // While offline the local room state may be stale, so the share must NOT be
  // queued (queuing would let it overwrite the room on reconnect). It is
  // deferred with a retryable failure flagged `deferred` so the content
  // controller keeps retrying after reconnect without burning its short
  // page-bridge attempt budget.
  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
  assert.equal(harness.calls.queueOrSendSharedVideo.length, 0);
  assert.deepEqual(response, { ok: false, deferred: true });
});

test("message controller defers auto-share next video while awaiting fresh room state after reconnect", async () => {
  const sharedVideo = {
    videoId: "BV1xx411c7mD",
    url: "https://www.bilibili.com/video/BV1xx411c7mD",
    title: "Old Video",
    sharedByMemberId: "member-1",
  };
  const harness = createControllerHarness({
    // The socket has re-opened (connected=true) but the re-sent room:join has
    // not yet been acknowledged with a fresh room:state, so the cached room
    // state/member token may be stale.
    connectionState: { connected: true, lastError: null },
    isRememberedSharedSourceTab: true,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      phase: "awaiting-snapshot",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo,
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  const senderTab = {
    id: 456,
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
  };
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender(senderTab),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  // Across the reconnect handshake the share must NOT be sent — queuing would
  // return success and silence the content retry even though the server can
  // still reject the video:share before the rejoin completes. Defer instead so
  // the content controller retries once authoritative room state lands.
  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
  assert.equal(harness.calls.queueOrSendSharedVideo.length, 0);
  assert.deepEqual(response, { ok: false, deferred: true });
});

test("message controller skips auto-share next video when the room moved past the scheduled shared video", async () => {
  const harness = createControllerHarness({
    isRememberedSharedSourceTab: true,
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: {
        roomCode: "ROOM01",
        sharedVideo: {
          videoId: "BV1Newer",
          url: "https://www.bilibili.com/video/BV1Newer",
          title: "Newer Video",
          sharedByMemberId: "member-1",
        },
        playback: null,
        members: [{ id: "member-1", name: "Alice" }],
      },
    },
  });
  const senderTab = {
    id: 456,
    url: "https://www.bilibili.com/video/BV199W9zEEcH",
  };
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
        targetNormalizedUrl: "https://www.bilibili.com/video/BV199W9zEEcH",
      },
    },
    createSender(senderTab),
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
  assert.deepEqual(harness.calls.queueOrSendSharedVideo, []);
  assert.equal(harness.calls.persistState, 0);
  assert.deepEqual(response, { ok: true });
});

test("message controller persists content:report-user and forwards profile update for active room members", async () => {
  const harness = createControllerHarness();
  let response: unknown;

  await harness.controller.handleRuntimeMessage(
    {
      type: "content:report-user",
      payload: { displayName: "Bob" },
    },
    {},
    (nextResponse) => {
      response = nextResponse;
    },
  );

  assert.equal(harness.roomSessionState.displayName, "Bob");
  assert.equal(harness.calls.persistProfileState, 1);
  assert.equal(harness.calls.persistState, 0);
  assert.deepEqual(harness.calls.sendToServer, [
    {
      type: "profile:update",
      payload: {
        memberToken: "member-token-1",
        displayName: "Bob",
      },
    },
  ]);
  assert.deepEqual(response, { ok: true });
});

test("a restarted worker cannot reuse sequences of even unconfirmed operations", async () => {
  const session: Record<string, number> = {};
  const storage = {
    async get() {
      return session;
    },
    async set(value: Record<string, number>) {
      Object.assign(session, value);
    },
  };
  const original = createPlaybackSequence();
  await original.reserve(storage);
  const first = original.next();
  const second = original.next();
  const restarted = createPlaybackSequence();
  await restarted.reserve(storage);
  const next = restarted.next();
  assert.ok(Number.isSafeInteger(next) && next > second && second > first);
  assert.ok(next > original.next());
});

test("refresh and tab switches reserve distinct playback sequences and preserve retries", async () => {
  const { controller, calls } = createControllerHarness();
  const reserved: number[] = [];
  for (const id of [123, 123, 456, 123]) {
    const sender = createSender({ id });
    let seq: unknown;
    await controller.handleRuntimeMessage(
      { type: "content:next-playback-seq" },
      sender,
      (response) => {
        seq = response;
      },
    );
    assert.ok(typeof seq === "number");
    reserved.push(seq);
    const payload = {
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
      currentTime: 12,
      playState: "paused",
      playbackRate: 1,
      updatedAt: 123,
      serverTime: 0,
      actorId: "member-1",
      seq,
    } as const;
    for (let i = 0; i < 2; i++) {
      await controller.handleRuntimeMessage(
        { type: "content:playback-update", payload },
        sender,
        () => {},
      );
      assert.deepEqual(calls.sendToServer.at(-1), {
        type: "playback:update",
        payload: { memberToken: "member-token-1", playback: payload },
      });
    }
  }
  assert.deepEqual(reserved, [101, 102, 103, 104]);
});

test("playback acknowledgements reflect the actual writable member and selected tab", async () => {
  const message = {
    type: "content:playback-update",
    payload: {
      url: "https://www.bilibili.com/video/BV1xx411c7mD",
      currentTime: 5,
      playState: "paused",
      playbackRate: 1,
      updatedAt: 1,
      serverTime: 0,
      actorId: "member-1",
      seq: 2,
    },
  } as const;
  const active = createControllerHarness();
  const closing = createControllerHarness();
  closing.connectionState.socket = {
    readyState: WebSocket.CLOSING,
  } as WebSocket;
  const bootstrap = createControllerHarness();
  seedSession(bootstrap.roomSessionState.session, {
    socketGeneration: 1,
    phase: "awaiting-snapshot",
  });
  const offline = createControllerHarness({
    connectionState: { connected: false, lastError: null },
  });
  const missing = createControllerHarness();
  seedSession(missing.roomSessionState.session, {
    phase: "recovering",
    memberToken: null,
  });
  const inactive = createControllerHarness({ isActiveSharedTab: false });
  for (const h of [active, offline, closing, bootstrap, missing, inactive]) {
    let response: unknown;
    await h.controller.handleRuntimeMessage(
      message,
      createSender({ id: 123 }),
      (value) => {
        response = value;
      },
    );
    assert.deepEqual(response, { ok: h === active });
    assert.equal(h.calls.sendToServer.length, h === active ? 1 : 0);
  }
});

test("message controller forwards content playback updates only for the active shared tab", async () => {
  const activeHarness = createControllerHarness();
  await activeHarness.controller.handleRuntimeMessage(
    {
      type: "content:playback-update",
      payload: {
        url: "https://www.bilibili.com/video/BV1xx411c7mD",
        currentTime: 12,
        playState: "playing",
        playbackRate: 1,
        updatedAt: 123,
        serverTime: 0,
        actorId: "remote-actor",
        seq: 1,
      },
    },
    createSender({ id: 123 }),
    () => undefined,
  );

  assert.deepEqual(activeHarness.calls.sendToServer, [
    {
      type: "playback:update",
      payload: {
        memberToken: "member-token-1",
        playback: {
          url: "https://www.bilibili.com/video/BV1xx411c7mD",
          currentTime: 12,
          playState: "playing",
          playbackRate: 1,
          updatedAt: 123,
          serverTime: 0,
          actorId: "member-1",
          seq: 1,
        },
      },
    },
  ]);

  const inactiveHarness = createControllerHarness({
    isActiveSharedTab: false,
  });
  await inactiveHarness.controller.handleRuntimeMessage(
    {
      type: "content:playback-update",
      payload: {
        url: "https://www.bilibili.com/video/BV1xx411c7mD",
        currentTime: 12,
        playState: "playing",
        playbackRate: 1,
        updatedAt: 123,
        serverTime: 0,
        actorId: "remote-actor",
        seq: 1,
      },
    },
    createSender({ id: 123 }),
    () => undefined,
  );

  assert.deepEqual(inactiveHarness.calls.sendToServer, []);
});

const GET_ROOM_STATE = { type: "content:get-room-state" } as const;

/** Send one `content:get-room-state` and return the response. */
async function getRoomState(
  harness: ReturnType<typeof createControllerHarness>,
  id = 123,
): Promise<unknown> {
  let response: unknown;
  await harness.controller.handleRuntimeMessage(
    GET_ROOM_STATE,
    createSender({ id }),
    (value) => {
      response = value;
    },
  );
  return response;
}

test("a rejoining socket exposes no cached roster or identity and sends no member controls", async () => {
  const h = createControllerHarness();
  const room = h.roomSessionState;
  seedSession(room.session, { phase: "rejoining", socketGeneration: 1 });
  await h.controller.handleRuntimeMessage(
    { type: "content:report-user", payload: { displayName: "Bob" } },
    {},
    () => {},
  );
  await h.controller.handleRuntimeMessage(
    {
      type: "content:playback-update",
      payload: {
        url: "https://www.bilibili.com/video/BV1xx411c7mD",
        currentTime: 12,
        playState: "paused",
        playbackRate: 1,
        updatedAt: 123,
        serverTime: 0,
        actorId: "local",
        seq: 1,
      },
    },
    createSender({ id: 123 }),
    () => {},
  );
  await h.controller.handleRuntimeMessage(
    { type: "content:get-share-context" },
    {},
    (value) => {
      assert.ok(isShareContextResponse(value) && value.error);
      assert.partialDeepStrictEqual(value, {
        ok: false,
        roomCode: "ROOM01",
        memberCount: null,
        sharedVideo: null,
      });
    },
  );
  assert.deepEqual(await getRoomState(h), {
    ok: false,
    memberId: null,
    roomCode: "ROOM01",
  });
  assert.equal(h.calls.persistProfileState, 1);
  assert.deepEqual(h.calls.sendToServer, []);
  seedSession(room.session, {
    phase: "awaiting-snapshot",
    socketGeneration: 1,
  });
  assert.deepEqual(await getRoomState(h), {
    ok: false,
    memberId: "member-1",
    roomCode: "ROOM01",
  });
  assert.equal(
    h.syncRequests().length,
    1,
    "accepted membership may request fresh state",
  );
});

test("a hydration read sees the coalesced seek without consuming the tab broadcast", async () => {
  const h = createControllerHarness();
  const { session } = h.roomSessionState;
  const seek = createRoomState({
    seq: 4,
    currentTime: 5,
    syncIntent: "explicit-seek",
  });
  const latest = createRoomState({ seq: 5, currentTime: 5.01 });
  session.apply(seek, "full", 1, 2);
  session.apply(latest, "playback", 1, 3);
  // The clock stub advances only the exposure by one second.
  assert.partialDeepStrictEqual(await getRoomState(h), {
    ok: true,
    roomState: {
      playback: { seq: 5, currentTime: 6.01, syncIntent: "explicit-seek" },
    },
  });
  assert.equal(
    session.forContent(latest, "broadcast").playback?.syncIntent,
    "explicit-seek",
  );
  assert.equal(session.saved().roomState?.playback?.syncIntent, undefined);
  assert.equal(session.saved().roomState?.playback?.currentTime, 5.01);
});

test("eight tabs share a refresh and each gets the cached state immediately", async () => {
  const cached = createControllerHarness();
  const replies = await Promise.all(
    Array.from({ length: 8 }, (_, id) => getRoomState(cached, id)),
  );
  for (const reply of replies) {
    assert.deepEqual(reply, {
      ok: true,
      roomState: cached.roomSessionState.session.cache,
      memberId: "member-1",
      roomCode: "ROOM01",
    });
  }
  assert.deepEqual(cached.syncRequests(), [
    { type: "sync:request", payload: { memberToken: "member-token-1" } },
  ]);
});

test("an empty cache still starts a refresh shared by all tabs", async () => {
  const uncached = createControllerHarness({
    roomSessionState: {
      roomCode: "ROOM01",
      memberToken: "member-token-1",
      memberId: "member-1",
      displayName: "Alice",
      roomState: null,
    },
  });
  const uncachedResponse = await getRoomState(uncached);
  await getRoomState(uncached, 456);
  assert.equal(uncached.syncRequests().length, 1);
  assert.equal((uncachedResponse as { ok: boolean }).ok, false);
});

test("serial loads share the socket budget even when every request succeeds immediately", async (t) => {
  const advance = installMonotonicTimers(t);
  const h = createControllerHarness();
  for (let id = 0; id < 8; id++) {
    await getRoomState(h, id);
    assert.equal(h.syncRequests().length, id < 7 ? 1 : 2);
    h.roomRefresh.receiveFullState("applied");
    advance(450, -10_000);
  }
  // The last page opened just after the second send. Even if its cached
  // snapshot applied successfully and it never asks again, it gets a read.
  advance(2550);
  assert.equal(h.syncRequests().length, 3);
  h.roomRefresh.receiveFullState("applied");
  advance(60_000);
  assert.equal(h.syncRequests().length, 3);
});

test("hydration never uses a previous token during rejoin or a closing socket", async () => {
  const h = createControllerHarness();
  seedSession(h.roomSessionState.session, {
    phase: "rejoining",
    socketGeneration: 1,
  });
  await getRoomState(h);
  seedSession(h.roomSessionState.session, { socketGeneration: 1 });
  h.connectionState.socket = { readyState: WebSocket.CLOSING } as WebSocket;
  await getRoomState(h);
  assert.deepEqual(h.syncRequests(), []);
  h.connectionState.socket = { readyState: WebSocket.OPEN } as WebSocket;
  seedSession(h.roomSessionState.session, {
    memberToken: "renewed",
    socketGeneration: 1,
  });
  await getRoomState(h);
  assert.deepEqual(h.syncRequests(), [
    { type: "sync:request", payload: { memberToken: "renewed" } },
  ]);
});

test("message controller does not request a sync while offline", async () => {
  // The remaining guards: without a live socket there is nobody to ask, and the
  // reconnect is kicked off instead.
  const harness = createControllerHarness({
    connectionState: { connected: false, lastError: null },
  });
  await getRoomState(harness);

  assert.deepEqual(harness.syncRequests(), []);
  assert.equal(harness.calls.connect, 1);
});

test("message controller answers and dismisses the announcement for popup and content", async () => {
  const visible = {
    id: "a1",
    level: "warning" as const,
    message: "维护",
    scheduledAt: null,
  };
  const dismissed: string[] = [];
  const harness = createControllerHarness({
    announcementController: {
      getVisible: () => (dismissed.includes(visible.id) ? null : visible),
      async dismiss(id) {
        dismissed.push(id);
      },
    },
  });
  const responses: unknown[] = [];
  const respond = (response: unknown) => {
    responses.push(response);
  };

  await harness.controller.handleRuntimeMessage(
    { type: "content:get-announcement" },
    {},
    respond,
  );
  await harness.controller.handleRuntimeMessage(
    { type: "content:dismiss-announcement", id: "a1" },
    {},
    respond,
  );
  await harness.controller.handleRuntimeMessage(
    { type: "popup:dismiss-announcement", id: "a2" },
    {},
    respond,
  );

  assert.deepEqual(responses, [
    { ok: true, announcement: visible },
    { ok: true },
    harness.popupState,
  ]);
  assert.deepEqual(dismissed, ["a1", "a2"]);
});

test("manual share handoff defers autoplay before the room reports its new owner", async () => {
  const url = "https://www.bilibili.com/video/BV199W9zEEcH";
  const harness = createControllerHarness({
    activePendingLocalShareUrl: url,
    hasActivePendingManualShare: true,
  });
  let response: unknown;
  await harness.controller.handleRuntimeMessage(
    {
      type: "content:auto-share-next-video",
      payload: {
        previousSharedUrl: url,
        targetNormalizedUrl: "https://www.bilibili.com/video/BV1aa411c7zz",
      },
    },
    createSender({ id: 456, url }),
    (value) => {
      response = value;
    },
  );
  assert.deepEqual(response, { ok: false, deferred: true });
  assert.deepEqual(harness.calls.getVideoPayloadFromTab, []);
});
