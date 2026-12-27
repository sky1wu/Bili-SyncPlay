import assert from "node:assert/strict";
import test from "node:test";
import { notifyContentTabs } from "../src/background/content-bus";
import { createPopupStateController } from "../src/background/popup-state-controller";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";
import type { BackgroundToContentMessage } from "../src/shared/messages";
import { seedSession } from "./room-session-fixture";

test("a delayed tab query cannot overwrite a new admission with an older connected or offline status", async (t) => {
  const original = globalThis.chrome;
  t.after(() => {
    Object.assign(globalThis, { chrome: original });
  });
  const queries: Array<() => void> = [];
  const deliveries: Promise<void>[] = [];
  const sent: BackgroundToContentMessage[] = [];
  Object.assign(globalThis, {
    chrome: {
      tabs: {
        query: () =>
          new Promise((resolve) => {
            queries.push(() => resolve([{ id: 1 }]));
          }),
        sendMessage: async (
          _id: number,
          message: BackgroundToContentMessage,
        ) => {
          sent.push(message);
        },
      },
    },
  });
  const state = createBackgroundRuntimeState();
  const { room, connection } = state;
  const popup = createPopupStateController({
    createState: () => state,
    getAnnouncement: () => null,
    getRetryInMs: () => null,
    notifyContentScripts: (read) => {
      const task = notifyContentTabs(read, []);
      deliveries.push(task);
      return task;
    },
  });
  connection.connected = true;
  connection.socket = { readyState: WebSocket.OPEN } as WebSocket;
  seedSession(room.session);
  popup.notifyAll();
  connection.connected = false;
  room.session.disconnected();
  popup.notifyAll();
  connection.connected = true;
  connection.socketGeneration++;
  seedSession(room.session, { socketGeneration: 1 });
  popup.notifyAll();
  // Progress and clock changes do not cancel a notification about this seat.
  room.session.apply(
    { roomCode: "ROOM01", members: [], sharedVideo: null, playback: null },
    "full",
    1,
  );
  state.clock.rttMs = 42;
  for (const index of [2, 1, 0]) {
    queries[index]();
    await deliveries[index];
  }
  assert.deepEqual(sent, [
    {
      type: "background:sync-status",
      payload: {
        roomCode: "ROOM01",
        memberId: "member-1",
        connected: true,
        rttMs: 42,
      },
    },
  ]);
  room.session.clear();
  connection.connected = false;
  popup.notifyAll();
  queries[3]();
  await deliveries[3];
  assert.equal(sent.length, 2);
  assert.partialDeepStrictEqual(sent[1], {
    payload: { roomCode: null, memberId: null, connected: false },
  });
});
