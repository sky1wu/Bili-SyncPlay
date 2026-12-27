import assert from "node:assert/strict";
import test from "node:test";
import {
  awaitingPlayback,
  needsInitialSnapshot,
  nextPlaybackPhase,
  playbackPermission,
  setRoomMembership,
  transitionPlayback,
  type PlaybackPhase,
} from "../src/content/playback-session";
import { createContentRuntimeState } from "../src/content/runtime-state";

const permissions = {
  idle: [false, false, "before-hydration", "before-hydration"],
  loading: [true, true, "before-hydration", "before-hydration"],
  resolving: [true, true, "hydration-gate", "gesture"],
  deferred: [true, false, "before-hydration", "before-hydration"],
  restoring: [true, false, "before-hydration", "before-hydration"],
  ready: [false, false, "open", "open"],
} as const satisfies Record<
  PlaybackPhase,
  readonly [boolean, boolean, string, string]
>;

test("every playback phase specifies its wait, retry and gesture permissions", () => {
  for (const phase of Object.keys(permissions) as PlaybackPhase[]) {
    assert.deepEqual(
      [
        awaitingPlayback(phase),
        needsInitialSnapshot(phase),
        playbackPermission(phase, false),
        playbackPermission(phase, true),
      ],
      permissions[phase],
      phase,
    );
    assert.equal(nextPlaybackPhase(phase, "left"), "idle");
    assert.equal(nextPlaybackPhase(phase, "entered"), "loading");
  }
});

test("a slow player cannot turn restoration into navigation or an already deferred pause", () => {
  const state = createContentRuntimeState();
  transitionPlayback(state, "entered");
  transitionPlayback(state, "applied");
  transitionPlayback(state, "navigated");
  assert.equal(state.playbackPhase, "resolving");
  transitionPlayback(state, "member-lost");
  for (const event of [
    "player-unavailable",
    "navigated",
    "pause-deferred",
  ] as const) {
    transitionPlayback(state, event);
    assert.equal(state.playbackPhase, "restoring");
  }
  const generation = state.playbackContextGeneration;
  transitionPlayback(state, "applied");
  transitionPlayback(state, "applied");
  assert.equal(state.playbackPhase, "ready");
  assert.equal(state.playbackContextGeneration, generation + 1);
});

test("status and reads share a single room and member boundary", () => {
  const state = createContentRuntimeState();
  const calls: string[] = [];
  const update = (code: string | null, member: string | null) =>
    setRoomMembership(state, code, member, {
      resetPlaybackDelivery() {
        calls.push("delivery");
      },
      resetPlaybackSyncState() {
        calls.push("room");
      },
      resetHydrationRetry() {
        calls.push("retry");
      },
    });
  update("A", "one");
  transitionPlayback(state, "applied");
  state.activeSharedUrl = "https://www.bilibili.com/video/BV1xx411c7mD";
  update("A", "one");
  update("A", null);
  update("A", null);
  update("A", "one");
  assert.equal(state.playbackPhase, "restoring");
  assert.deepEqual(calls, ["delivery"]);
  assert.ok(state.activeSharedUrl);
  update("B", "two");
  assert.equal(state.playbackPhase, "loading");
  assert.equal(state.activeSharedUrl, null);
  update(null, null);
  assert.equal(state.playbackPhase, "idle");
  assert.deepEqual(calls, ["delivery", "room", "retry", "room", "retry"]);
});

test("a status arriving after a snapshot does not roll the page back to loading", () => {
  const state = createContentRuntimeState();
  transitionPlayback(state, "applied");
  const unexpected = () =>
    assert.fail("first membership must not reset a delivered snapshot");
  setRoomMembership(state, "A", "one", {
    resetPlaybackDelivery: unexpected,
    resetPlaybackSyncState: unexpected,
    resetHydrationRetry: unexpected,
  });
  assert.equal(state.playbackPhase, "ready");
});
