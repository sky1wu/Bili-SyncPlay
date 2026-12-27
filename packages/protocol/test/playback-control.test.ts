import assert from "node:assert/strict";
import test from "node:test";
import {
  isExplicitControlSyncIntent,
  isPlaybackControl,
  PLAYBACK_SYNC_INTENTS,
} from "../src/index.js";

test("only explicit commands and deliberate non-terminal pauses outrank progress", () => {
  for (const playState of ["playing", "paused", "buffering"] as const) {
    assert.equal(isPlaybackControl({ playState }), false);
    for (const syncIntent of PLAYBACK_SYNC_INTENTS) {
      assert.equal(isPlaybackControl({ playState, syncIntent }), true);
      assert.equal(isExplicitControlSyncIntent(syncIntent), true);
    }
    assert.equal(
      isPlaybackControl({ playState, userInitiated: true }),
      playState === "paused",
    );
    assert.equal(
      isPlaybackControl({ playState, userInitiated: true, naturalEnd: true }),
      false,
    );
  }
  assert.equal(
    isExplicitControlSyncIntent(undefined),
    false,
    "a user pause still goes through follow arbitration",
  );
});
