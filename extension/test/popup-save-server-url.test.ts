import assert from "node:assert/strict";
import test from "node:test";

import { bindPopupActions } from "../src/popup/popup-actions";
import { createPopupUiStateStore } from "../src/popup/popup-store";
import {
  createServerUrlDraftState,
  updateServerUrlDraft,
} from "../src/popup/server-url-draft";
import type { PopupRefs } from "../src/popup/popup-view";
import type { BackgroundPopupState } from "../src/shared/messages";
import { setLocaleForTests } from "../src/shared/i18n";

const REF_KEYS = [
  "announcementBanner",
  "announcementMessage",
  "announcementMeta",
  "announcementDismissButton",
  "serverStatus",
  "roomStatus",
  "membersStatus",
  "message",
  "roomPanelSession",
  "roomPanelJoined",
  "roomPanelRejoining",
  "roomPanelIdle",
  "roomCodeInput",
  "copyRoomButton",
  "shareCurrentVideoButton",
  "sharedVideoCard",
  "sharedVideoTitle",
  "sharedVideoMeta",
  "sharedVideoOwner",
  "logs",
  "memberList",
  "copyLogsButton",
  "pageShareButtonEnabledInput",
  "serverUrlInput",
  "saveServerUrlButton",
  "debugMemberStatus",
  "retryStatusValue",
  "retryStatusCount",
  "clockStatus",
  "createRoomButton",
  "joinRoomButton",
  "leaveRoomButton",
] as const;

function createFakeRef(): EventTarget & Record<string, unknown> {
  const target = new EventTarget();
  const element = target as EventTarget & Record<string, unknown>;
  element.value = "";
  element.disabled = false;
  element.textContent = "";
  element.hidden = false;
  element.innerHTML = "";
  element.classList = {
    toggle: () => {},
    contains: () => false,
    add: () => {},
    remove: () => {},
  };
  return element;
}

function createRefs(): PopupRefs {
  const refs = Object.create(null) as Record<string, unknown>;
  for (const key of REF_KEYS) {
    refs[key] = createFakeRef();
  }
  return refs as unknown as PopupRefs;
}

function createState(
  overrides: Partial<BackgroundPopupState> = {},
): BackgroundPopupState {
  return {
    connected: true,
    serverUrl: "ws://current.example/",
    error: null,
    roomCode: null,
    joinToken: null,
    memberId: null,
    displayName: null,
    roomState: null,
    pendingCreateRoom: false,
    pendingJoinRoomCode: null,
    retryInMs: null,
    retryAttempt: 0,
    clockOffsetMs: null,
    rttMs: null,
    pageShareButtonEnabled: true,
    announcement: null,
    logs: [],
    ...overrides,
  };
}

function wrapStateMessage(state: BackgroundPopupState): {
  type: "background:state";
  payload: BackgroundPopupState;
} {
  return { type: "background:state", payload: state };
}

function installChromeRuntimeStub(
  handler: (message: unknown) => BackgroundPopupState,
): void {
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      async sendMessage(message: unknown): Promise<unknown> {
        return wrapStateMessage(handler(message));
      },
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

type BindArgs = Parameters<typeof bindPopupActions>[0];

function buildBindings(overrides: Partial<BindArgs> = {}): BindArgs {
  const refs = overrides.refs ?? createRefs();
  const uiStateStore = overrides.uiStateStore ?? createPopupUiStateStore();
  const serverUrlDraft =
    overrides.serverUrlDraft ?? createServerUrlDraftState();
  return {
    refs,
    leaveGuardMs: 0,
    uiStateStore,
    serverUrlDraft,
    queryState: async () => createState(),
    applyActionState: () => {},
    render: () => {},
    sendPopupLog: async () => {},
    applyRoomActionControlState: () => {},
    getPopupState: () => null,
    ...overrides,
  };
}

test("saveServerUrl surfaces a notice when the backend silently normalizes the URL", async () => {
  setLocaleForTests("zh-CN");
  try {
    const refs = createRefs();
    const uiStateStore = createPopupUiStateStore();
    const serverUrlDraft = createServerUrlDraftState();
    updateServerUrlDraft(serverUrlDraft, "   ", "ws://current.example/");

    installChromeRuntimeStub((message) => {
      const typed = message as { type?: string };
      if (typed.type === "popup:set-server-url") {
        return createState({ serverUrl: "ws://default.example/" });
      }
      return createState();
    });

    bindPopupActions(buildBindings({ refs, uiStateStore, serverUrlDraft }));

    (refs.saveServerUrlButton as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    await flushMicrotasks();

    const message = uiStateStore.getState().localStatusMessage ?? "";
    assert.match(message, /ws:\/\/default\.example\//);
    assert.match(message, /调整/);
  } finally {
    setLocaleForTests(null);
  }
});

test("saveServerUrl surfaces a notice when only surrounding whitespace was trimmed", async () => {
  setLocaleForTests("zh-CN");
  try {
    const refs = createRefs();
    const uiStateStore = createPopupUiStateStore();
    const serverUrlDraft = createServerUrlDraftState();
    updateServerUrlDraft(
      serverUrlDraft,
      "  ws://trimmed.example/  ",
      "ws://current.example/",
    );

    const requests: unknown[] = [];
    installChromeRuntimeStub((message) => {
      const typed = message as { type?: string; serverUrl?: string };
      if (typed.type === "popup:set-server-url") {
        requests.push(typed.serverUrl);
        return createState({ serverUrl: "ws://trimmed.example/" });
      }
      return createState();
    });

    bindPopupActions(buildBindings({ refs, uiStateStore, serverUrlDraft }));

    (refs.saveServerUrlButton as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    await flushMicrotasks();

    assert.deepEqual(requests, ["ws://trimmed.example/"]);
    const message = uiStateStore.getState().localStatusMessage ?? "";
    assert.match(message, /ws:\/\/trimmed\.example\//);
    assert.match(message, /调整/);
  } finally {
    setLocaleForTests(null);
  }
});

test("saveServerUrl leaves localStatusMessage untouched when the backend reports an error", async () => {
  setLocaleForTests("zh-CN");
  try {
    const refs = createRefs();
    const uiStateStore = createPopupUiStateStore();
    const serverUrlDraft = createServerUrlDraftState();
    updateServerUrlDraft(
      serverUrlDraft,
      "http://oops",
      "ws://current.example/",
    );

    installChromeRuntimeStub((message) => {
      const typed = message as { type?: string };
      if (typed.type === "popup:set-server-url") {
        return createState({
          serverUrl: "ws://current.example/",
          error: "服务端地址必须以 ws:// 或 wss:// 开头。",
        });
      }
      return createState();
    });

    bindPopupActions(buildBindings({ refs, uiStateStore, serverUrlDraft }));

    (refs.saveServerUrlButton as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    await flushMicrotasks();

    assert.equal(uiStateStore.getState().localStatusMessage, null);
  } finally {
    setLocaleForTests(null);
  }
});

test("saveServerUrl clears a previous localStatusMessage on a successful save", async () => {
  setLocaleForTests("zh-CN");
  try {
    const refs = createRefs();
    const uiStateStore = createPopupUiStateStore();
    const serverUrlDraft = createServerUrlDraftState();
    updateServerUrlDraft(
      serverUrlDraft,
      "ws://next.example/",
      "ws://current.example/",
    );
    uiStateStore.patch({ localStatusMessage: "leftover" });

    installChromeRuntimeStub((message) => {
      const typed = message as { type?: string };
      if (typed.type === "popup:set-server-url") {
        return createState({ serverUrl: "ws://next.example/" });
      }
      return createState();
    });

    bindPopupActions(buildBindings({ refs, uiStateStore, serverUrlDraft }));

    (refs.saveServerUrlButton as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    await flushMicrotasks();

    assert.equal(uiStateStore.getState().localStatusMessage, null);
  } finally {
    setLocaleForTests(null);
  }
});

test("page share button setting sends the updated enabled value", async () => {
  const refs = createRefs();
  const requests: unknown[] = [];

  installChromeRuntimeStub((message) => {
    const typed = message as { type?: string; enabled?: boolean };
    if (typed.type === "popup:set-page-share-button-enabled") {
      requests.push(message);
      return createState({ pageShareButtonEnabled: Boolean(typed.enabled) });
    }
    return createState();
  });

  bindPopupActions(buildBindings({ refs }));

  (
    refs.pageShareButtonEnabledInput as unknown as { checked: boolean }
  ).checked = false;
  (refs.pageShareButtonEnabledInput as unknown as EventTarget).dispatchEvent(
    new Event("change"),
  );
  await flushMicrotasks();

  assert.deepEqual(requests, [
    { type: "popup:set-page-share-button-enabled", enabled: false },
  ]);
});

function shareBindings(share: () => Promise<unknown>) {
  const state = createState({
    roomCode: "ROOM01",
    memberId: "member",
    roomState: {
      roomCode: "ROOM01",
      members: [],
      playback: null,
      sharedVideo: null,
    },
  });
  const bindings = buildBindings({ getPopupState: () => state });
  Object.assign(globalThis, {
    chrome: {
      runtime: {
        async sendMessage(message: { type: string }) {
          if (message.type === "popup:get-active-video")
            return {
              ok: true,
              tabId: 1,
              payload: {
                video: {
                  videoId: "BV1xx411c7mD",
                  url: "https://www.bilibili.com/video/BV1xx411c7mD",
                  title: "Video",
                },
                playback: null,
              },
            };
          assert.deepEqual(message, {
            type: "popup:share-current-video",
            confirmation: {
              roomCode: "ROOM01",
              previousUrl: null,
              videoUrl: "https://www.bilibili.com/video/BV1xx411c7mD",
            },
          });
          return share();
        },
      },
    },
  });
  bindPopupActions(bindings);
  return {
    state,
    click: async () => {
      bindings.refs.shareCurrentVideoButton.dispatchEvent(new Event("click"));
      await flushMicrotasks();
    },
    message: () => bindings.uiStateStore.getState().localStatusMessage,
  };
}

test("the popup keeps its own share rejection across an unrelated room refresh and clears it on retry", async () => {
  let ok = false;
  const h = shareBindings(async () =>
    ok
      ? { ok: true, outcome: "confirmed" }
      : { ok: false, error: "Share rate limited" },
  );
  await h.click();
  h.state.error = null;
  assert.equal(h.message(), "Share rate limited");
  ok = true;
  await h.click();
  assert.equal(h.message(), null);
});

test("a late popup share rejection cannot replace a newer result or cross rooms", async () => {
  for (const leave of [false, true]) {
    let resolve!: (result: unknown) => void;
    const pending = new Promise((r) => {
      resolve = r;
    });
    let first = true;
    const h = shareBindings(async () =>
      first ? pending : { ok: false, error: "current" },
    );
    await h.click();
    first = false;
    if (leave) h.state.roomCode = null;
    else await h.click();
    resolve({ ok: false, error: "old" });
    await flushMicrotasks();
    assert.equal(h.message(), leave ? null : "current");
  }
});
