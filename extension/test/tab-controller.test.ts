import { seedSession } from "./room-session-fixture";
import assert from "node:assert/strict";
import test from "node:test";
import { createTabController } from "../src/background/tab-controller";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";

function createController() {
  const state = createBackgroundRuntimeState();
  const controller = createTabController({
    connectionState: state.connection,
    roomSessionState: state.room,
    shareState: state.share,
    log: () => {},
    normalizeUrl: (url) => url ?? null,
    bilibiliVideoUrlPatterns: [],
  });
  return { controller, shareState: state.share, state };
}

test("reclaimSharedSourceTabIfUnclaimed claims an unbound source tab", () => {
  const { controller, shareState } = createController();
  shareState.sharedTabId = null;

  assert.equal(controller.reclaimSharedSourceTabIfUnclaimed(42), true);
  assert.equal(shareState.sharedTabId, 42);
  assert.equal(controller.isRememberedSharedSourceTab(42), true);
});

test("reclaimSharedSourceTabIfUnclaimed does not hijack a tab already bound to another", () => {
  const { controller, shareState } = createController();
  shareState.sharedTabId = 7;

  assert.equal(controller.reclaimSharedSourceTabIfUnclaimed(42), false);
  // The existing binding is left untouched so a non-source tab cannot steal it.
  assert.equal(shareState.sharedTabId, 7);
});

test("reclaimSharedSourceTabIfUnclaimed ignores an undefined tab id", () => {
  const { controller, shareState } = createController();
  shareState.sharedTabId = null;

  assert.equal(controller.reclaimSharedSourceTabIfUnclaimed(undefined), false);
  assert.equal(shareState.sharedTabId, null);
});

test("canReclaimSharedSourceTab reports reclaimability without mutating the binding", () => {
  const { controller, shareState } = createController();

  shareState.sharedTabId = null;
  assert.equal(controller.canReclaimSharedSourceTab(42), true);
  // The probe must not claim the binding — the real claim happens later, only
  // after the auto-share payload validates.
  assert.equal(shareState.sharedTabId, null);

  assert.equal(controller.canReclaimSharedSourceTab(undefined), false);

  shareState.sharedTabId = 7;
  assert.equal(controller.canReclaimSharedSourceTab(42), false);
  assert.equal(shareState.sharedTabId, 7);
});

test("tab lookups cannot open the cached video before bootstrap or after the seat changes", async (t) => {
  const before = globalThis.chrome;
  t.after(() => {
    Object.assign(globalThis, { chrome: before });
  });
  for (const action of [
    "ensureSharedVideoOpen",
    "openSharedVideoFromPopup",
  ] as const) {
    const { controller, state } = createController();
    const { connection, room } = state;
    connection.connected = true;
    connection.socket = { readyState: WebSocket.OPEN } as WebSocket;
    const roomState = {
      roomCode: "ROOM01",
      members: [],
      playback: null,
      sharedVideo: {
        videoId: "BV199W9zEEcH",
        url: "https://www.bilibili.com/video/BV199W9zEEcH",
        title: "Video",
      },
    };
    let reads = 0;
    let opens = 0;
    Object.assign(globalThis, {
      chrome: {
        tabs: {
          query: async () => {
            reads++;
            return [];
          },
          create: async () => {
            opens++;
            return { id: 7 };
          },
        },
      },
    });
    seedSession(room.session, { roomState, phase: "awaiting-snapshot" });
    await controller[action]();
    assert.equal(reads, 0);
    room.session.apply(roomState, "full", 0);
    const old = controller[action]();
    seedSession(room.session, { roomState });
    const current = controller[action]();
    await Promise.all([old, current]);
    assert.equal(reads, 2);
    assert.equal(opens, 1);
    assert.equal(state.share.sharedTabId, 7);
  }
});

test("a tab removed during lookup falls back to a new tab without stealing a replacement binding", async (t) => {
  const original = globalThis.chrome;
  t.after(() => {
    Object.assign(globalThis, { chrome: original });
  });
  for (const stage of ["get", "update", "query", "create"] as const) {
    for (const replacement of [null, 33]) {
      const { controller, state } = createController();
      const { connection, room, share } = state;
      const video = {
        videoId: "BV199W9zEEcH",
        url: "https://www.bilibili.com/video/BV199W9zEEcH",
        title: "B",
      };
      seedSession(room.session, {
        roomState: {
          roomCode: "ROOM01",
          members: [],
          playback: null,
          sharedVideo: video,
        },
      });
      connection.connected = true;
      connection.socket = { readyState: WebSocket.OPEN } as WebSocket;
      share.sharedTabId = stage === "get" || stage === "update" ? 1 : null;
      let created = 0;
      Object.assign(globalThis, {
        chrome: {
          tabs: {
            get: async () => {
              if (stage === "get") {
                share.sharedTabId = replacement;
                throw Error("tab removed");
              }
              return { id: 1, url: "https://www.bilibili.com/video/BV1old" };
            },
            update: async () => {
              if (stage === "update") {
                share.sharedTabId = replacement;
                throw Error("tab removed");
              }
            },
            query: async () => {
              if (stage === "query") share.sharedTabId = replacement;
              return [];
            },
            create: async () => {
              created++;
              if (stage === "create") share.sharedTabId = replacement;
              return { id: 91 };
            },
          },
        },
      });
      await controller.ensureSharedVideoOpen();
      assert.equal(share.sharedTabId, replacement ?? 91, stage);
      assert.equal(
        created,
        replacement === null || stage === "create" ? 1 : 0,
        stage,
      );
      assert.equal(
        share.lastOpenedSharedUrl,
        replacement === null ? video.url : null,
        stage,
      );
    }
  }
});
