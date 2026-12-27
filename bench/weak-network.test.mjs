import test from "node:test";
import assert from "node:assert/strict";
import { connectPair } from "./lib/playback-browser.mjs";
import { createSchedule, createSteppedClock } from "./lib/weak-link.mjs";
import { recoveryTime } from "./lib/playback-measurement.mjs";

test("the injected server clock step applies once at the chosen boundary", () => {
  let now = 1000;
  const clock = createSteppedClock(-1250, 500, {
    now: () => now,
    timeOrigin: 10000,
  });
  assert.equal(clock.now(), 11000);
  clock.start(now);
  now += 499;
  assert.equal(clock.now(), 11499);
  now += 1;
  assert.equal(clock.now(), 10250);
  now += 300;
  assert.equal(clock.now(), 10550);
});

test("spikes target the first playing frame each minute, independently per direction", () => {
  const release = createSchedule("spike");
  assert.equal(release(300, 0, true, false), 320);
  assert.equal(release(400, 100, false, true), 420);
  assert.equal(release(500, 200, true, true), 1900);
  assert.equal(release(2500, 2200, true, true), 2520);
  assert.equal(release(60300, 60000, true, true), 61700);
});

test("queued frames stay ordered through a stall and recovery", () => {
  const release = createSchedule("backlog");
  assert.equal(release(1000, 0, true, true), 6000);
  assert.equal(release(3125, 2125, true, true), 6000);
  assert.equal(release(5250, 4250, false, false), 6000);
  assert.equal(release(7100, 6100, false, true), 7120);
});

test("jitter is repeatable and sustained delay ends with the injection window", () => {
  const jitter = createSchedule("jitter");
  assert.deepEqual(
    [0, 2000, 4000].map((t) => jitter(t, t, true, true) - t),
    [1500, 20, 870],
  );
  const high = createSchedule("sustained");
  assert.equal(high(1000, 0, true, true), 2500);
  assert.equal(high(3000, 2000, true, true), 4500);
  assert.equal(high(5000, 4000, false, true), 5020);
});

test("recovery requires two uninterrupted seconds of simultaneous playback within 450ms", () => {
  const sample = (atMs, driftMs = 0, paused = false) => ({
    atMs,
    driftMs,
    a: { paused: false, time: atMs / 1000, readyState: 4 },
    b: { paused, time: (atMs - driftMs) / 1000, readyState: 4 },
  });
  const samples = [
    sample(500),
    sample(1000),
    sample(2000, -451),
    sample(3000),
    sample(4000, 0, true),
    sample(4200, 450),
    sample(6100),
  ];
  assert.equal(recoveryTime(samples, 1000), null);
  assert.equal(recoveryTime([...samples, sample(6200)], 1000), 3200);
});

test("recovery rejects stalls while both players report unpaused", () => {
  for (const reason of ["frozen", "waiting", "seeking", "one frozen"]) {
    const samples = Array.from({ length: 11 }, (_, i) => ({
      atMs: i * 200,
      driftMs: 0,
      a: {
        paused: false,
        time: reason === "frozen" ? 0 : i / 5,
        readyState: 4,
      },
      b: {
        paused: false,
        time: reason.includes("frozen") ? 0 : i / 5,
        readyState: reason === "waiting" && i === 5 ? 2 : 4,
        seeking: reason === "seeking" && i === 5,
      },
    }));
    assert.equal(recoveryTime(samples, 0), null, reason);
  }
});

const ticket = { roomCode: "ROOM01", joinToken: "invite" };
const previous = { url: "https://www.bilibili.com/video/BV1xx411c7mD" };
const video = { url: previous.url + "?p=2" };

function benchmarkPair({ sharedVideo = null, readError, shareError } = {}) {
  const events = [];
  const roomState = { roomCode: ticket.roomCode, sharedVideo };
  // Credentials arrive before the owner's snapshot. The peer can still
  // report the old video after the share has been acknowledged.
  const ownerStates = [null, null, roomState];
  const peerStates = [
    roomState,
    roomState,
    { ...roomState, sharedVideo: video },
  ];
  const a = {
    state() {
      const state = ownerStates.shift();
      if (state) events.push("owner ready");
      return { ...ticket, roomState: state };
    },
    send(type, payload) {
      events.push(type);
      if (type === "create-room") return;
      if (type === "get-active-video")
        return readError
          ? { ok: false, error: readError }
          : { ok: true, payload: { video } };
      assert.equal(type, "share-current-video");
      assert.deepEqual(payload, {
        confirmation: {
          roomCode: ticket.roomCode,
          previousUrl: sharedVideo?.url ?? null,
          videoUrl: video.url,
        },
      });
      return shareError ? { ok: false, error: shareError } : { ok: true };
    },
    page: {
      click: (selector) => events.push(selector),
      waitForFunction: () => events.push("owner playing"),
    },
  };
  const b = {
    send(type, payload) {
      assert.deepEqual(payload, ticket);
      events.push(type);
    },
    state() {
      const state = peerStates.shift();
      if (state.sharedVideo === video) events.push("peer received");
      return { ...ticket, roomState: state };
    },
    page: { waitForFunction: () => events.push("peer playing") },
  };
  return { a, b, events };
}

const beforeShare = [
  "create-room",
  "join-room",
  "owner ready",
  "get-active-video",
];

test("the benchmark confirms the active video and waits for the peer before playing", async () => {
  const { a, b, events } = benchmarkPair({ sharedVideo: previous });
  await connectPair(a, b);
  assert.deepEqual(events, [
    ...beforeShare,
    "share-current-video",
    "peer received",
    "#toggle",
    "owner playing",
    "peer playing",
  ]);
});

test("a video change during confirmation aborts the benchmark without retrying", async () => {
  const { a, b, events } = benchmarkPair({ shareError: "video changed" });
  await assert.rejects(connectPair(a, b), /video changed/);
  assert.deepEqual(events, [...beforeShare, "share-current-video"]);
});

test("an unreadable active video stops the benchmark before sharing", async () => {
  const { a, b, events } = benchmarkPair({ readError: "tab closed" });
  await assert.rejects(connectPair(a, b), /tab closed/);
  assert.deepEqual(events, beforeShare);
});
