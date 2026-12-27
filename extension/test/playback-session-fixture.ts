import assert from "node:assert/strict";
import { transitionPlayback } from "../src/content/playback-session";
import type { ContentRuntimeState } from "../src/content/runtime-state";

export function establishPlayback(state: ContentRuntimeState): void {
  transitionPlayback(state, "applied");
}

export function assertWaitingForFirstSnapshot(
  state: ContentRuntimeState,
): void {
  assert.equal(state.playbackPhase, "loading");
}
