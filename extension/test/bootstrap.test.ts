import assert from "node:assert/strict";
import test from "node:test";
import { bootstrapBackground } from "../src/background/bootstrap";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";
import { INVALID_SERVER_URL_MESSAGE } from "../src/background/server-url";
import type { PersistedBackgroundSnapshot } from "../src/background/storage-manager";
import type { DebugLogEntry } from "../src/shared/messages";

function createPersistedSnapshot(
  overrides: Partial<PersistedBackgroundSnapshot> = {},
): PersistedBackgroundSnapshot {
  return {
    roomCode: null,
    joinToken: null,
    memberToken: null,
    memberId: null,
    displayName: null,
    roomState: null,
    serverUrl: null,
    pageShareButtonEnabled: true,
    ...overrides,
  };
}

test("bootstrap skips auto reconnect when persisted serverUrl is invalid", async () => {
  const state = createBackgroundRuntimeState();
  const logs: Array<{ scope: DebugLogEntry["scope"]; message: string }> = [];
  let connectCalls = 0;
  let tabRemovedListener: ((tabId: number) => void) | null = null;

  await bootstrapBackground({
    state,
    loadPersistedBackgroundSnapshot: async () =>
      createPersistedSnapshot({
        roomCode: "ROOM01",
        joinToken: "join-token",
        serverUrl: "http://localhost:8787",
      }),
    connect: () => {
      connectCalls += 1;
    },
    log: (scope, message) => {
      logs.push({ scope, message });
    },
    broadcastPopupState: () => {
      throw new Error(
        "broadcastPopupState should not run during bootstrap for this case.",
      );
    },
    addTabRemovedListener: (listener) => {
      tabRemovedListener = listener;
    },
  });

  assert.equal(connectCalls, 0);
  assert.equal(state.room.session.target?.roomCode, "ROOM01");
  assert.equal(state.room.session.target?.joinToken, "join-token");
  assert.equal(state.connection.serverUrl, "http://localhost:8787");
  assert.equal(state.settings.pageShareButtonEnabled, true);
  assert.equal(state.connection.lastError, INVALID_SERVER_URL_MESSAGE);
  assert.equal(typeof tabRemovedListener, "function");
  assert.equal(
    logs.some(
      (entry) =>
        entry.scope === "background" &&
        entry.message.includes(
          "Skipped reconnect because persisted server URL is invalid",
        ),
    ),
    true,
  );
});

test("bootstrap reconnects when persisted serverUrl is valid", async () => {
  const state = createBackgroundRuntimeState();
  let connectCalls = 0;

  await bootstrapBackground({
    state,
    loadPersistedBackgroundSnapshot: async () =>
      createPersistedSnapshot({
        roomCode: "ROOM01",
        joinToken: "join-token",
        serverUrl: "ws://localhost:8787",
      }),
    connect: () => {
      connectCalls += 1;
    },
    log: () => {},
    broadcastPopupState: () => {},
    addTabRemovedListener: () => {},
  });

  assert.equal(connectCalls, 1);
  assert.equal(state.connection.serverUrl, "ws://localhost:8787");
  assert.equal(state.settings.pageShareButtonEnabled, true);
  assert.equal(state.connection.lastError, null);
});

test("bootstrap restores the persisted page share button setting", async () => {
  const state = createBackgroundRuntimeState();

  await bootstrapBackground({
    state,
    loadPersistedBackgroundSnapshot: async () =>
      createPersistedSnapshot({
        pageShareButtonEnabled: false,
      }),
    connect: () => {},
    log: () => {},
    broadcastPopupState: () => {},
    addTabRemovedListener: () => {},
  });

  assert.equal(state.settings.pageShareButtonEnabled, false);
});
