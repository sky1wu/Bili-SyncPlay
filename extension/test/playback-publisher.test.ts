import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { SharedVideo } from "@bili-syncplay/protocol";
import {
  createRoomState,
  createScrubHarness,
  createVideo,
} from "./sync-controller-fixture";

function holdSequences(
  harness: ReturnType<typeof createScrubHarness>["harness"],
) {
  const replies: Array<(seq: number) => void> = [];
  harness.setReserve(() => new Promise((resolve) => replies.push(resolve)));
  return replies;
}

test("a newer pause displaces a progress sample still reserving its sequence", async (t) => {
  const { harness, state, video, sent, timers } = createScrubHarness(true);
  t.after(timers.restore);
  const replies = holdSequences(harness);
  const tick = harness.controller.broadcastPlayback(video, "timeupdate");
  await nextTurn();
  state.lastExplicitUserAction = { kind: "pause", at: 20_000 };
  video.paused = true;
  const pause = harness.controller.broadcastPlayback(video, "pause");
  await nextTurn();
  assert.equal(replies.length, 2);
  replies[0](101);
  await tick;
  replies[1](102);
  await pause;
  assert.deepEqual(
    sent.map((p) => [p.seq, p.playState, p.userInitiated]),
    [[102, "paused", true]],
  );
});

test("a heartbeat cannot take a reservation from an explicit rate change", async (t) => {
  const { harness, state, video, sent, timers } = createScrubHarness(true);
  t.after(timers.restore);
  const replies = holdSequences(harness);
  state.lastExplicitUserAction = { kind: "ratechange", at: 20_000 };
  video.playbackRate = 1.5;
  const change = harness.controller.broadcastPlayback(video, "ratechange");
  await nextTurn();
  const tick = harness.controller.broadcastPlayback(video, "timeupdate");
  await nextTurn();
  if (replies[1]) replies[1](102);
  await tick;
  replies[0](101);
  await change;
  assert.deepEqual(
    sent.map((p) => [p.seq, p.syncIntent]),
    [[101, "explicit-ratechange"]],
  );
  assert.equal(replies.length, 1);
});

test("an old timeupdate cannot resample a pause after asynchronous identity resolution", async (t) => {
  const { harness, state, video, sharedVideo, sent, timers } =
    createScrubHarness(true);
  t.after(timers.restore);
  let resolveRead!: (v: SharedVideo) => void;
  harness.setCurrentPlaybackVideoOverride(
    () =>
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
  );
  const tick = harness.controller.broadcastPlayback(video, "timeupdate");
  harness.setCurrentPlaybackVideoOverride(null);
  state.lastExplicitUserAction = { kind: "pause", at: 20_000 };
  video.paused = true;
  await harness.controller.broadcastPlayback(video, "pause");
  resolveRead(sharedVideo);
  await tick;
  assert.deepEqual(
    sent.map((p) => [p.playState, p.userInitiated]),
    [["paused", true]],
  );
});

for (const kind of ["pause", "ratechange", "seek"] as const) {
  test(
    "a progress reservation yields while a new " +
      kind +
      " is resolving its video",
    async (t) => {
      const { harness, state, video, sent, timers, sharedVideo } =
        createScrubHarness(true);
      t.after(timers.restore);
      const replies = holdSequences(harness);
      video.currentTime = 24;
      const progress = harness.controller.broadcastPlayback(
        video,
        "timeupdate",
      );
      await nextTurn();
      let resolveVideo!: (v: SharedVideo) => void;
      harness.setCurrentPlaybackVideoOverride(
        () =>
          new Promise((resolve) => {
            resolveVideo = resolve;
          }),
      );
      harness.setNow(20_002);
      state.lastUserGestureAt = 20_002;
      state.lastExplicitUserAction = { kind, at: 20_002 };
      if (kind === "pause") video.paused = true;
      if (kind === "ratechange") video.playbackRate = 1.5;
      if (kind === "seek") video.currentTime = 5;
      const control = harness.controller.broadcastPlayback(
        video,
        kind === "seek" ? "seeking" : kind,
      );
      replies[0](101);
      await progress;
      resolveVideo(sharedVideo);
      await nextTurn();
      replies[1](102);
      await control;
      assert.deepEqual(
        sent.map((p) => p.seq),
        [102],
      );
    },
  );
}

for (const replaced of [false, true]) {
  test(
    "an overlapping progress sample keeps the latest position" +
      (replaced ? " on a replacement player" : ""),
    async (t) => {
      const { harness, video, sent, timers } = createScrubHarness(true);
      t.after(timers.restore);
      const replies = holdSequences(harness);
      video.currentTime = 24;
      const old = harness.controller.broadcastPlayback(video, "timeupdate");
      await nextTurn();
      const current = replaced ? createVideo() : video;
      current.currentTime = 27.1;
      harness.setVideoElement(current);
      harness.setNow(23_100);
      const next = harness.controller.broadcastPlayback(current, "timeupdate");
      await nextTurn();
      replies[0](101);
      await old;
      replies[1]?.(102);
      await next;
      assert.deepEqual(
        sent.map((p) => [p.currentTime, p.seq]),
        [[27.1, replaced ? 102 : 101]],
      );
      assert.equal(replies.length, replaced ? 2 : 1);
    },
  );
}

for (const source of ["play", "ratechange", "seeking"] as const) {
  test(
    "a replacement player can send progress while the old " +
      source +
      " waits for a sequence",
    async (t) => {
      const { harness, state, video, sent, timers } = createScrubHarness(true);
      t.after(timers.restore);
      const replies = holdSequences(harness);
      state.lastExplicitUserAction = {
        kind: source === "seeking" ? "seek" : source,
        at: 20_000,
      };
      if (source === "ratechange") video.playbackRate = 1.5;
      const previous = harness.controller.broadcastPlayback(video, source);
      await nextTurn();
      const current = createVideo({
        currentTime: 24.25,
        playbackRate: video.playbackRate,
      });
      harness.setVideoElement(current);
      harness.setNow(20_250);
      const next = harness.controller.broadcastPlayback(current, "timeupdate");
      await nextTurn();
      replies[0](101);
      await previous;
      replies[1]?.(102);
      await next;
      assert.deepEqual(
        sent.map((p) => [p.seq, p.currentTime]),
        [[102, 24.25]],
      );
    },
  );
}

for (const ok of [false, true]) {
  test(
    "a replacement player is independent of a late " +
      (ok ? "positive" : "negative") +
      " forwarding receipt",
    async (t) => {
      const { harness, state, video, timers } = createScrubHarness(true);
      t.after(timers.restore);
      const replies: Array<(result: { ok: boolean }) => void> = [];
      harness.setSendPlaybackUpdateOverride(
        () => new Promise((resolve) => replies.push(resolve)),
      );
      state.lastExplicitUserAction = { kind: "ratechange", at: 20_000 };
      video.playbackRate = 1.5;
      const previous = harness.controller.broadcastPlayback(
        video,
        "ratechange",
      );
      await nextTurn();
      const current = createVideo({ currentTime: 27.4, playbackRate: 1.5 });
      harness.setVideoElement(current);
      harness.setNow(22_300);
      const next = harness.controller.broadcastPlayback(current, "timeupdate");
      await nextTurn();
      replies[1]?.({ ok: true });
      await next;
      replies[0]({ ok });
      await previous;
      assert.equal(replies.length, 2);
      assert.equal(state.lastLocalPlaybackVersion?.seq, 2);
    },
  );
}

test("progress rechecks the live play state before a delayed waiting event resolves", async (t) => {
  const { harness, video, sent, timers, sharedVideo } =
    createScrubHarness(true);
  t.after(timers.restore);
  const replies = holdSequences(harness);
  const tick = harness.controller.broadcastPlayback(video, "timeupdate");
  await nextTurn();
  let identify!: (video: SharedVideo) => void;
  harness.setCurrentPlaybackVideoOverride(
    () =>
      new Promise((resolve) => {
        identify = resolve;
      }),
  );
  video.readyState = 2;
  video.currentTime += 0.01;
  harness.setNow(20_010);
  const stalled = harness.controller.broadcastPlayback(video, "waiting");
  await nextTurn();
  replies[0](101);
  await tick;
  identify(sharedVideo);
  await nextTurn();
  replies[1](102);
  await stalled;
  assert.deepEqual(
    sent.map((p) => p.playState),
    ["buffering"],
  );
});

for (const source of ["pause", "seeking", "ratechange"] as const) {
  test(
    "an unnumbered " +
      source +
      " cannot shield a replacement player from a room update",
    async (t) => {
      const { harness, state, video, timers } = createScrubHarness(true);
      t.after(timers.restore);
      const replies = holdSequences(harness);
      state.lastExplicitUserAction = {
        kind: source === "seeking" ? "seek" : source,
        at: 20_000,
      };
      if (source === "pause") video.paused = true;
      if (source === "ratechange") video.playbackRate = 1.5;
      const previous = harness.controller.broadcastPlayback(video, source);
      await nextTurn();
      const replacement = createVideo({ currentTime: 15 });
      harness.setVideoElement(replacement);
      harness.setNow(20_250);
      await harness.controller.applyRoomState(
        createRoomState({
          currentTime: 50,
          serverTime: 20_200,
          playbackRate: 1,
          playState: "playing",
          syncIntent:
            source === "ratechange" ? "explicit-ratechange" : "explicit-seek",
        }),
      );
      replies[0](101);
      await previous;
      assert.equal(
        harness.debugLogs.some((m) =>
          /result=(?:local-intent-guard|pending-local-explicit)/.test(m),
        ),
        false,
      );
      assert.equal(replacement.currentTime, 50);
    },
  );
}

test("a buffering observation cannot claim a recent rate gesture on another player", async (t) => {
  const { harness, state, video, timers, sent } = createScrubHarness(true);
  t.after(timers.restore);
  state.lastExplicitUserAction = { kind: "ratechange", at: 20_000 };
  video.playbackRate = 1.5;
  await harness.controller.broadcastPlayback(video, "ratechange");
  assert.equal(state.pendingLocalPlaybackOverride?.seq, 1);
  harness.setNow(20_200);
  const replacement = createVideo({
    currentTime: 30,
    readyState: 2,
    playbackRate: 1.5,
  });
  harness.setVideoElement(replacement);
  await harness.controller.broadcastPlayback(replacement, "waiting");
  assert.deepEqual(
    sent.map((p) => [p.playState, p.syncIntent]),
    [
      ["playing", "explicit-ratechange"],
      ["buffering", undefined],
    ],
  );
  assert.notEqual(state.pendingLocalPlaybackOverride?.seq, 2);
});

test("a sequence cannot combine a new timeline with an obsolete playback rate", async (t) => {
  const { harness, video, timers, sent } = createScrubHarness(true);
  t.after(timers.restore);
  const replies = holdSequences(harness);
  const tick = harness.controller.broadcastPlayback(video, "timeupdate");
  await nextTurn();
  // The DOM has changed, but its ratechange callback has not run yet.
  video.playbackRate = 1.5;
  video.currentTime += 0.5;
  replies[0](101);
  await tick;
  assert.equal(sent.length, 0);
});
