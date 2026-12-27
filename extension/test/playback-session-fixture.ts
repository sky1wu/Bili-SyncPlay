import assert from "node:assert/strict";
import type { ContentRuntimeState } from "../src/content/runtime-state";

// A bound page has accepted a snapshot, can publish playback, and needs no
// bootstrap retry. Set up all three facts together in controller tests.
export function establishPlayback(state: ContentRuntimeState): void {
  state.pendingRoomStateHydration = false;
  state.hasReceivedInitialRoomState = true;
  state.hydrationReady = true;
}

export function assertWaitingForFirstSnapshot(
  state: ContentRuntimeState,
): void {
  assert.equal(state.pendingRoomStateHydration, true);
  assert.equal(state.hasReceivedInitialRoomState, false);
  assert.equal(state.hydrationReady, false);
}
