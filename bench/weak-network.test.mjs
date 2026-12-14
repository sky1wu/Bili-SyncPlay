import test from "node:test";
import assert from "node:assert/strict";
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
