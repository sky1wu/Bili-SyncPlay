import assert from "node:assert/strict";
import test from "node:test";
import { driftingClock } from "./spike/clock.mjs";
import { closeEnough } from "./spike/media.mjs";
import {
  validateRestart,
  dispose,
  sourceLine,
  contentObservationLines,
  until,
} from "./spike/runtime.mjs";

test("observation points reject missing or ambiguous bundle lines", () => {
  assert.equal(sourceLine("header\nconnect()", "connect()"), 1);
  assert.throws(() => sourceLine("other", "connect()"), /Expected one/);
  assert.throws(
    () => sourceLine("connect()\nconnect()", "connect()"),
    /Expected one/,
  );
});

test("the hydration logpoint follows successful reads across changes to the guard", () => {
  const send = "return await chrome.runtime.sendMessage(message)";
  const event = 'debugLog("Hydrate room state success for " + code)';
  for (const guard of [
    "if (response?.ok && response.roomState) {",
    "if (response.ok && response.roomState) {",
    "if (ready) {",
  ]) {
    assert.deepEqual(
      contentObservationLines([send, guard, event, "}"].join("\n")),
      { send: 0, hydrated: 2 },
    );
    assert.throws(
      () => contentObservationLines([send, guard, "}"].join("\n")),
      /Expected one/,
    );
  }
});

test("startup waits fail when no worker appears", async () => {
  await assert.rejects(
    until(() => false, "worker", 1),
    /Timed out: worker/,
  );
});
test("all disposers run in reverse even after a close fails", async () => {
  const order = [];
  await assert.rejects(
    dispose([
      () => order.push(1),
      async () => {
        order.push(2);
        throw Error("close");
      },
    ]),
    AggregateError,
  );
  assert.deepEqual(order, [2, 1]);
});
test("media convergence checks readiness, state, rate and separate position tolerances", () => {
  const a = { at: 1, paused: false, ready: 3, rate: 1.5 };
  assert.ok(closeEnough(a, { ...a, at: 1.4 }, true, 1.5));
  for (const change of [
    { at: 1.46 },
    { ready: 2 },
    { paused: true },
    { rate: 1 },
    { seeking: true },
  ])
    assert.equal(closeEnough(a, { ...a, ...change }, true, 1.5), false);
  const paused = { ...a, paused: true };
  assert.ok(closeEnough(paused, { ...paused, at: 1.1 }, false, 1.5));
  assert.ok(!closeEnough(paused, { ...paused, at: 1.16 }, false, 1.5));
});
test("the server clock loses five seconds continuously without reversing", () => {
  let time = 0;
  const clock = driftingClock(() => time);
  const first = clock.now();
  time = 2500;
  const start = clock.now();
  assert.equal(start - first, 2500);
  clock.begin(time);
  let last = start;
  for (let i = 1; i <= 30000; i++) {
    time++;
    const next = clock.now();
    assert.ok(next >= last && next <= last + 1);
    last = next;
  }
  assert.equal(last - start, 25000);
  time += 500;
  assert.equal(clock.now() - last, 500);
});

test("an old worker, a different target, or a premature wake cannot prove recovery", () => {
  const probe = {
    target: "ext",
    current: "ext",
    previous: { id: "old" },
    fresh: { id: "new", at: 3 },
    first: { label: "connect", at: 2 },
    stopped: 1,
    cleared: true,
  };
  assert.equal(validateRestart(probe).next, "new");
  for (const patch of [
    { current: undefined },
    { current: "other" },
    { cleared: false },
    { fresh: { id: "old", at: 3 } },
    { first: { at: 4 } },
  ]) {
    assert.throws(() => validateRestart({ ...probe, ...patch }));
  }
});

test("a stalled read cannot outlive its wait budget", async () => {
  await assert.rejects(
    until(() => new Promise(() => {}), "stalled", 10),
    /Timed out: stalled/,
  );
});
