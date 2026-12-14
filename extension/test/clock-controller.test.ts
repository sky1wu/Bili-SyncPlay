import assert from "node:assert/strict";
import test from "node:test";
import type { RoomState } from "@bili-syncplay/protocol";
import { createClockController } from "../src/background/clock-controller";
import { resolvePlaybackAnchorAtMs } from "../src/background/clock-sync";
import { createBackgroundRuntimeState } from "../src/background/runtime-state";
import type {
  ClockState,
  ConnectionState,
} from "../src/background/runtime-state";

function createHarness(): {
  controller: ReturnType<typeof createClockController>;
  clockState: ClockState;
  connectionState: ConnectionState;
  setMonotonicNow: (value: number) => void;
} {
  let monotonicNow = 1_000;
  const clockState: ClockState = {
    clockOffsetMs: null,
    rttMs: null,
    clockSamples: [],
    clockSyncTimer: null,
  };
  const connectionState = createBackgroundRuntimeState().connection;
  connectionState.connected = true;
  const controller = createClockController({
    connectionState,
    clockState,
    sendToServer: () => {},
    log: () => {},
    getMonotonicNow: () => monotonicNow,
  });

  return {
    controller,
    connectionState,
    clockState,
    setMonotonicNow: (value) => {
      monotonicNow = value;
    },
  };
}

function roomState(args: {
  seq: number;
  currentTime: number;
  playState?: "playing" | "paused";
  playbackRate?: number;
  serverTime?: number;
}): RoomState {
  return {
    roomCode: "ABC123",
    members: [],
    sharedVideo: null,
    playback: {
      actorId: "peer",
      seq: args.seq,
      url: "https://www.bilibili.com/video/BV1",
      playState: args.playState ?? "playing",
      currentTime: args.currentTime,
      playbackRate: args.playbackRate ?? 1,
      serverTime: args.serverTime ?? 0,
      updatedAt: args.serverTime ?? 0,
    },
  };
}

test("reconnect preserves the cached position without inheriting the old connection's delay", () => {
  const { controller, connectionState, setMonotonicNow } = createHarness();
  const cached = roomState({ seq: 1, currentTime: 42, serverTime: 10000 });
  controller.markPlaybackArrival(cached.playback, 1000, cached.roomCode);
  connectionState.socketGeneration++;
  setMonotonicNow(4000);
  assert.equal(
    controller.compensateRoomState(cached).playback!.currentTime,
    45,
  );
  // A bootstrap replay of the same frame must not make the old connection
  // the baseline for the next observation.
  controller.markPlaybackArrival(cached.playback, 4100, cached.roomCode);
  setMonotonicNow(4500);
  const next = roomState({ seq: 2, currentTime: 44, serverTime: 12000 });
  controller.markPlaybackArrival(next.playback, 4500, next.roomCode);
  assert.equal(controller.compensateRoomState(next).playback!.currentTime, 44);
});

test("sustained downlink delay preserves continuous playback through recovery", () => {
  const { controller, setMonotonicNow } = createHarness();
  // An arbitrary server epoch. The second and third updates spend an extra
  // 1.48s in transit. The final one gets through normally again.
  const serverStart = 1_750_000_000_000;
  for (const [seq, lag] of [
    [1, 0],
    [2, 1480],
    [3, 1480],
    [4, 0],
  ]) {
    const elapsed = (seq - 1) * 2125;
    const state = roomState({
      seq,
      currentTime: 42 + elapsed / 1000,
      serverTime: serverStart + elapsed,
    });
    const arrived = 1000 + elapsed + lag;
    controller.markPlaybackArrival(state.playback, arrived, state.roomCode);
    setMonotonicNow(arrived + 15);
    const expected = 42 + (elapsed + lag + 15) / 1000;
    // Hydration reads first, then normal delivery with the original stamp.
    for (const stamp of [undefined, arrived]) {
      const result = controller.compensateRoomState(state, stamp);
      assert.ok(
        Math.abs(result.playback!.currentTime - expected) < 0.001,
        `seq=${seq} expected ${expected}, got ${result.playback!.currentTime}`,
      );
    }
    assert.equal(state.playback!.currentTime, 42 + elapsed / 1000);
  }
});

test("downlink delay follows the receiving socket across senders and scales with base rate", () => {
  const { controller, setMonotonicNow } = createHarness();
  const start = roomState({
    seq: 9,
    currentTime: 42,
    serverTime: 10000,
    playbackRate: 1.5,
  });
  controller.markPlaybackArrival(start.playback, 1000, start.roomCode);
  const next = roomState({
    seq: 2,
    currentTime: 45,
    serverTime: 12000,
    playbackRate: 1.5,
  });
  next.playback!.actorId = "other";
  controller.markPlaybackArrival(next.playback, 4500, next.roomCode);
  // A repeated broadcast cannot add another 1.5 seconds.
  controller.markPlaybackArrival(next.playback, 4800, next.roomCode);
  setMonotonicNow(5000);
  assert.equal(controller.compensateRoomState(next).playback!.currentTime, 48);
});

test("the server's snapshot age is credited once alongside added downlink delay", () => {
  const { controller, setMonotonicNow } = createHarness();
  const first = roomState({ seq: 1, currentTime: 42, serverTime: 10000 });
  controller.markPlaybackArrival(
    first.playback,
    resolvePlaybackAnchorAtMs(1400, 400),
    first.roomCode,
  );
  const next = roomState({ seq: 2, currentTime: 44, serverTime: 12000 });
  const anchor = resolvePlaybackAnchorAtMs(5200, 700);
  controller.markPlaybackArrival(next.playback, anchor, next.roomCode);
  setMonotonicNow(5200);
  // The additional 1.5s in flight and 700ms of server age are independent.
  assert.equal(
    controller.compensateRoomState(next, anchor).playback!.currentTime,
    46.2,
  );
  // A deliberate seek supersedes that estimate even if its target happens
  // to coincide with natural progression.
  const seek = roomState({ seq: 3, currentTime: 46, serverTime: 14000 });
  seek.playback!.syncIntent = "explicit-seek";
  controller.markPlaybackArrival(seek.playback, 6500, seek.roomCode);
  setMonotonicNow(6500);
  assert.equal(controller.compensateRoomState(seek).playback!.currentTime, 46);
});

test("a server clock step alone neither invents nor erases downlink delay", () => {
  for (const lag of [0, 1480]) {
    const { controller, setMonotonicNow } = createHarness();
    const intervals = [0, 2125, 3374, 876, 2125];
    let serverTime = 10000;
    for (const [seq, interval] of intervals.entries()) {
      serverTime += interval;
      const state = roomState({
        seq,
        serverTime,
        currentTime: 42 + seq * 2.125,
      });
      const delay = seq > 0 && seq < 4 ? lag : 0;
      const arrival = 1000 + seq * 2125 + delay;
      setMonotonicNow(arrival);
      controller.markPlaybackArrival(state.playback, arrival, state.roomCode);
      assert.equal(
        controller.compensateRoomState(state).playback!.currentTime,
        state.playback!.currentTime + delay / 1000,
        `lag=${lag}, seq=${seq}`,
      );
    }
  }
});

test("downlink estimates reject discontinuities and never learn from a stored snapshot", () => {
  for (const reason of [
    "cold read",
    "new socket",
    "new room",
    "new URL",
    "pause",
    "buffer",
    "seek",
    "rate change",
    "page reload",
    "real stall",
    "long silence",
    "excessive gap",
  ]) {
    const { controller, connectionState, setMonotonicNow } = createHarness();
    const first = roomState({ seq: 1, serverTime: 10000, currentTime: 42 });
    if (reason === "cold read") controller.compensateRoomState(first);
    else controller.markPlaybackArrival(first.playback, 1000, first.roomCode);
    const interval = reason === "long silence" ? 8000 : 2000;
    const next = roomState({
      seq: 2,
      serverTime: 10000 + interval,
      currentTime: 42 + interval / 1000,
    });
    const playback = next.playback!;
    switch (reason) {
      case "new socket":
        connectionState.socketGeneration++;
        break;
      case "new room":
        next.roomCode = "SECOND";
        break;
      case "new URL":
        playback.url += "?p=2";
        break;
      case "page reload":
        playback.seq = 1;
        break;
      case "seek":
        playback.syncIntent = "explicit-seek";
        break;
      case "rate change":
        playback.playbackRate = 2;
        playback.currentTime = 46;
        break;
      case "real stall":
        playback.currentTime -= 1;
        break;
      case "pause":
      case "buffer":
        controller.markPlaybackArrival(
          {
            ...first.playback!,
            playState: reason === "pause" ? "paused" : "buffering",
          },
          1200,
          first.roomCode,
        );
        break;
    }
    const arrival =
      1000 + interval + (reason === "excessive gap" ? 5000 : 1480);
    setMonotonicNow(arrival);
    controller.markPlaybackArrival(playback, arrival, next.roomCode);
    assert.equal(
      controller.compensateRoomState(next).playback!.currentTime,
      playback.currentTime,
      reason,
    );
  }
});

test("small repeated server clock adjustments do not accumulate as downlink delay", () => {
  const { controller, setMonotonicNow } = createHarness();
  for (let i = 0; i < 8; i++) {
    const state = roomState({
      seq: i + 1,
      serverTime: 10000 + i * 1900,
      currentTime: 42 + i * 2,
    });
    const arrival = 1000 + i * 2000;
    setMonotonicNow(arrival);
    controller.markPlaybackArrival(state.playback, arrival, state.roomCode);
    assert.equal(
      controller.compensateRoomState(state).playback!.currentTime,
      state.playback!.currentTime,
    );
  }
});

test("downlink delay starting in the same interval as a server clock step uses relay duration", () => {
  for (const step of [-1250, 1250]) {
    const { controller, setMonotonicNow } = createHarness();
    for (const [seq, lag] of [
      [1, 0],
      [2, 1480],
      [3, 1480],
      [4, 0],
    ]) {
      const elapsed = (seq - 1) * 2125;
      const state = roomState({
        seq,
        currentTime: 42 + elapsed / 1000,
        serverTime: 10000 + elapsed + (seq === 1 ? 0 : step),
      });
      const at = 1000 + elapsed + lag;
      setMonotonicNow(at);
      controller.markPlaybackArrival(
        state.playback,
        at,
        state.roomCode,
        elapsed,
      );
      assert.equal(
        controller.compensateRoomState(state).playback!.currentTime,
        state.playback!.currentTime + lag / 1000,
        `seq=${seq}, step=${step}`,
      );
    }
  }
});

test("a freshly arrived snapshot is passed through as reported", () => {
  const { controller } = createHarness();

  const compensated = controller.compensateRoomState(
    roomState({ seq: 1, currentTime: 42 }),
  );

  assert.equal(compensated.playback!.currentTime, 42);
});

test("replaying the same snapshot advances it by the time since it arrived", () => {
  const { controller, setMonotonicNow } = createHarness();
  const state = roomState({ seq: 1, currentTime: 42 });

  controller.compensateRoomState(state);
  setMonotonicNow(3_500);

  // 2.5s of real time passed since this snapshot arrived, so the room has moved
  // on by 2.5s of content — a late-binding tab must be told where it is *now*.
  assert.ok(
    Math.abs(
      controller.compensateRoomState(state).playback!.currentTime - 44.5,
    ) < 0.001,
  );
});

test("anchors on the supplied arrival stamp, not on the call", () => {
  // Work between arrival and applying a snapshot (persisting state, opening the
  // shared video's tab) is not instant, and the room plays on through it.
  const { controller, setMonotonicNow } = createHarness();
  setMonotonicNow(1_800);

  const compensated = controller.compensateRoomState(
    roomState({ seq: 1, currentTime: 42 }),
    1_000,
  );

  assert.ok(Math.abs(compensated.playback!.currentTime - 42.8) < 0.001);
});

test("keeps extrapolating from the arrival stamp on later replays", () => {
  const { controller, setMonotonicNow } = createHarness();
  const state = roomState({ seq: 1, currentTime: 42 });
  setMonotonicNow(1_500);
  controller.compensateRoomState(state, 1_000);

  setMonotonicNow(3_000);

  assert.ok(
    Math.abs(controller.compensateRoomState(state).playback!.currentTime - 44) <
      0.001,
  );
});

test("each new snapshot re-anchors instead of accumulating", () => {
  const { controller, setMonotonicNow } = createHarness();

  controller.compensateRoomState(roomState({ seq: 1, currentTime: 42 }));
  setMonotonicNow(3_100);
  const next = controller.compensateRoomState(
    roomState({ seq: 2, currentTime: 44.1 }),
  );

  assert.equal(next.playback!.currentTime, 44.1);
});

test("a wall-clock step cannot move the extrapolated position", () => {
  // The failure this design exists to remove: the server in WSL and the browser
  // on the host disagree by an amount that jumps by ~1s within a ping interval.
  // Anchoring on a monotonic local clock makes `serverTime` — and therefore any
  // disagreement with it — irrelevant.
  const { controller, setMonotonicNow } = createHarness();
  const arrived = roomState({ seq: 1, currentTime: 42, serverTime: 1_000 });
  controller.compensateRoomState(arrived);

  setMonotonicNow(2_000);
  const stepped = controller.compensateRoomState(
    roomState({ seq: 1, currentTime: 42, serverTime: 1_000 }),
  );

  assert.ok(Math.abs(stepped.playback!.currentTime - 43) < 0.001);
});

test("scales the advance by the room playback rate", () => {
  const { controller, setMonotonicNow } = createHarness();
  const state = roomState({ seq: 1, currentTime: 42, playbackRate: 2 });

  controller.compensateRoomState(state);
  setMonotonicNow(2_000);

  assert.ok(
    Math.abs(controller.compensateRoomState(state).playback!.currentTime - 44) <
      0.001,
  );
});

test("paused snapshots are never extrapolated", () => {
  const { controller, setMonotonicNow } = createHarness();
  const paused = roomState({ seq: 1, currentTime: 42, playState: "paused" });

  controller.compensateRoomState(paused);
  setMonotonicNow(60_000);

  assert.equal(
    controller.compensateRoomState(paused).playback!.currentTime,
    42,
  );
});

test("a paused snapshot does not become the anchor for the next playing one", () => {
  const { controller, setMonotonicNow } = createHarness();

  controller.compensateRoomState(
    roomState({ seq: 1, currentTime: 42, playState: "paused" }),
  );
  setMonotonicNow(30_000);
  const resumed = controller.compensateRoomState(
    roomState({ seq: 2, currentTime: 42 }),
  );

  assert.equal(resumed.playback!.currentTime, 42);
});

test("updateClockOffset still publishes the diagnostic offset and rtt", () => {
  const { controller, clockState } = createHarness();

  // A round trip of ~40ms with the server clock ~200ms ahead. The reply is timed
  // against the real wall clock inside the controller, so allow a few ms of slack
  // for the call itself.
  const sentAt = Date.now() - 40;
  const serverStamp = sentAt + 20 + 200;
  controller.updateClockOffset(sentAt, serverStamp, serverStamp);

  assert.ok(
    Math.abs(clockState.rttMs! - 40) <= 5,
    `unexpected rtt ${clockState.rttMs}`,
  );
  assert.ok(
    Math.abs(clockState.clockOffsetMs! - 200) <= 5,
    `unexpected offset ${clockState.clockOffsetMs}`,
  );
  assert.equal(clockState.clockSamples.length, 1);
});

test("a reused seq at a repeated position is still a new snapshot", () => {
  // `seq` restarts at 0 on every content-script load, so identity cannot rest on
  // it: a member who reloads and resumes where an early-seq snapshot already was
  // would otherwise match a key the controller has seen, and inherit its anchor.
  const { controller, setMonotonicNow } = createHarness();
  controller.compensateRoomState(
    roomState({ seq: 1, currentTime: 42, serverTime: 1_000 }),
  );

  setMonotonicNow(120_000);
  const afterReload = controller.compensateRoomState(
    roomState({ seq: 1, currentTime: 42, serverTime: 500_000 }),
  );

  assert.equal(afterReload.playback!.currentTime, 42);
});

test("a pause drops the anchor so nothing extrapolates across it", () => {
  const { controller, setMonotonicNow } = createHarness();
  const playing = roomState({ seq: 1, currentTime: 42, serverTime: 1_000 });
  controller.compensateRoomState(playing);

  controller.compensateRoomState(
    roomState({
      seq: 2,
      currentTime: 42,
      serverTime: 2_000,
      playState: "paused",
    }),
  );
  setMonotonicNow(120_000);

  // Same snapshot as before the pause: without dropping the anchor this would be
  // advanced by the whole paused interval.
  assert.equal(
    controller.compensateRoomState(playing).playback!.currentTime,
    42,
  );
});

test("an explicit arrival corrects an anchor a reader established late", () => {
  // A snapshot is readable before its own handler finishes, so a rehydrating
  // content script can ask for it — with no arrival time — first, anchoring it at
  // request time. Reported by Codex review on #210.
  const { controller, setMonotonicNow } = createHarness();
  const state = roomState({ seq: 1, currentTime: 42, serverTime: 1_000 });

  setMonotonicNow(2_500);
  controller.compensateRoomState(state); // hydration read, anchors at 2500
  setMonotonicNow(3_000);
  controller.compensateRoomState(state, 1_000); // handler: it arrived at 1000

  setMonotonicNow(4_000);

  // 3s since the real arrival, not 1.5s since it was first read.
  assert.ok(
    Math.abs(controller.compensateRoomState(state).playback!.currentTime - 45) <
      0.001,
  );
});

test("a later arrival stamp never pushes an anchor forward", () => {
  const { controller, setMonotonicNow } = createHarness();
  const state = roomState({ seq: 1, currentTime: 42, serverTime: 1_000 });
  controller.compensateRoomState(state, 1_000);

  setMonotonicNow(3_000);
  controller.compensateRoomState(state, 2_500);

  assert.ok(
    Math.abs(controller.compensateRoomState(state).playback!.currentTime - 44) <
      0.001,
  );
});

test("an arrival marked at ingress survives a reader compensating first", () => {
  // The member-delta and hydration paths compensate without an arrival time; with
  // the anchor already recorded at ingress they no longer restart it.
  const { controller, setMonotonicNow } = createHarness();
  const state = roomState({ seq: 1, currentTime: 42, serverTime: 1_000 });

  controller.markPlaybackArrival(state.playback, 1_000, state.roomCode);
  setMonotonicNow(3_000);

  assert.ok(
    Math.abs(controller.compensateRoomState(state).playback!.currentTime - 44) <
      0.001,
  );
});

test("marking a non-playing arrival drops the anchor", () => {
  const { controller, setMonotonicNow } = createHarness();
  const playing = roomState({ seq: 1, currentTime: 42, serverTime: 1_000 });
  controller.markPlaybackArrival(playing.playback, 1_000, playing.roomCode);

  controller.markPlaybackArrival(
    roomState({
      seq: 2,
      currentTime: 42,
      serverTime: 2_000,
      playState: "paused",
    }).playback,
    2_000,
    playing.roomCode,
  );
  setMonotonicNow(120_000);

  assert.equal(
    controller.compensateRoomState(playing).playback!.currentTime,
    42,
  );
});

test("a repeated arrival of one snapshot keeps the earliest", () => {
  const { controller, setMonotonicNow } = createHarness();
  const state = roomState({ seq: 1, currentTime: 42, serverTime: 1_000 });

  controller.markPlaybackArrival(state.playback, 1_000, state.roomCode);
  controller.markPlaybackArrival(state.playback, 2_500, state.roomCode);
  setMonotonicNow(3_000);

  assert.ok(
    Math.abs(controller.compensateRoomState(state).playback!.currentTime - 44) <
      0.001,
  );
});
