import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyPlayback,
  derivePlaybackSyncIntent,
  progressSampleDue,
} from "../src/content/playback-broadcast";
import type { LocalPlaybackEventSource } from "../src/content/runtime-state";

function deriveAfterSeek(
  eventSource: LocalPlaybackEventSource,
  now: number,
): ReturnType<typeof derivePlaybackSyncIntent> {
  return derivePlaybackSyncIntent({
    eventSource,
    lastExplicitUserAction: { kind: "seek", at: 20_000 },
    lastForcedPauseAt: 0,
    now,
    userGestureGraceMs: 1_200,
  });
}

test("the seek's own events carry explicit-seek", () => {
  for (const eventSource of [
    "seeking",
    "seeked",
    "play",
    "playing",
    "canplay",
  ] as const) {
    assert.equal(
      deriveAfterSeek(eventSource, 20_100),
      "explicit-seek",
      `${eventSource} should carry the seek intent`,
    );
  }
});

test("the periodic timeupdate heartbeat never carries explicit-seek", () => {
  // `timeupdate` broadcasts fire once ~2s have passed since the last one, so
  // after a seek there is reliably one inside the 2.5s intent window. Receivers
  // bypass ordinary drift thresholds for explicit seeks, so tagging the
  // heartbeat can make peers jump again ~2s after each seek.
  assert.equal(deriveAfterSeek("timeupdate", 22_100), undefined);
  // Not merely a window question — it must not carry the intent at any point.
  assert.equal(deriveAfterSeek("timeupdate", 20_100), undefined);
});

test("explicit-seek still expires once the broadcast grace elapses", () => {
  assert.equal(deriveAfterSeek("seeked", 22_400), "explicit-seek");
  assert.equal(deriveAfterSeek("seeked", 22_600), undefined);
});

test("an unrelated action kind never produces explicit-seek", () => {
  assert.equal(
    derivePlaybackSyncIntent({
      eventSource: "seeked",
      lastExplicitUserAction: { kind: "play", at: 20_000 },
      lastForcedPauseAt: 0,
      now: 20_100,
      userGestureGraceMs: 1_200,
    }),
    undefined,
  );
});

test("a ratechange gesture is reported as explicit-ratechange", () => {
  assert.equal(
    derivePlaybackSyncIntent({
      eventSource: "ratechange",
      lastExplicitUserAction: { kind: "ratechange", at: 20_000 },
      lastForcedPauseAt: 0,
      now: 20_100,
      userGestureGraceMs: 1_200,
    }),
    "explicit-ratechange",
  );
});

test("an action that predates a forced pause is not an active user intent", () => {
  assert.equal(
    derivePlaybackSyncIntent({
      eventSource: "seeked",
      lastExplicitUserAction: { kind: "seek", at: 20_000 },
      lastForcedPauseAt: 20_050,
      now: 20_100,
      userGestureGraceMs: 1_200,
    }),
    undefined,
  );
});

test("the periodic clock applies only to ordinary samples from a playing element", () => {
  assert.equal(progressSampleDue(false, 2000), false);
  assert.equal(progressSampleDue(false, 2001), true);
  assert.equal(progressSampleDue(true, 4000), false);
  const tick = {
    eventSource: "timeupdate",
    playState: "playing",
    syncIntent: undefined,
    userInitiated: false,
  } as const;
  assert.equal(classifyPlayback(tick), "progress");
  for (const eventSource of [
    "play",
    "canplay",
    "waiting",
    "stalled",
    "manual",
  ] as const) {
    assert.equal(classifyPlayback({ ...tick, eventSource }), "observation");
  }
  assert.equal(
    classifyPlayback({ ...tick, playState: "buffering" }),
    "observation",
  );
  assert.equal(
    classifyPlayback({
      ...tick,
      eventSource: "pause",
      playState: "paused",
      userInitiated: true,
    }),
    "control",
  );
  assert.equal(
    classifyPlayback({ ...tick, playState: "paused", naturalEnd: true }),
    "observation",
  );
  assert.equal(
    classifyPlayback({
      ...tick,
      eventSource: "seeked",
      syncIntent: "explicit-seek",
    }),
    "control",
  );
  assert.equal(
    classifyPlayback({
      ...tick,
      eventSource: "ratechange",
      syncIntent: "explicit-ratechange",
    }),
    "control",
  );
});
