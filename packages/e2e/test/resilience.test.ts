import { until, bounded } from "../../../bench/spike/runtime.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { createRun, withRun } from "../src/run.js";
import { catalog } from "../src/catalog.js";
import { verifyResilienceScope } from "../src/operations.js";
import { followedJump } from "../src/hold.js";
import type { Pair } from "../src/oracles.js";
import { traffic, onlyHeartbeats, explicitSeek } from "../src/control.js";
import { link, type Packet } from "../src/link.js";
import { intervals, delayed, matchesDelay } from "../src/weak.js";

test("resilience scope keeps all 58 keys, including the 29 P0 keys", () => {
  const required = catalog.filter((o) =>
    [21, 22, 23, 29, 31, 32, 33, 34, 35, 36, 37].includes(
      Number(o.requirementId.slice(-3)),
    ),
  );
  const keys = required.map((o) => o.operationKey);
  assert.equal(required.filter((o) => o.priority === "P0").length, 29);
  assert.equal(verifyResilienceScope(keys), 58);
  for (const k of keys)
    assert.throws(
      () => verifyResilienceScope(keys.filter((x) => x !== k)),
      /missing or unexpected/,
    );
  assert.throws(() => verifyResilienceScope([...keys, "room.create"]));
});

const frame: Packet = {
  connection: 1,
  up: false,
  type: "room:state",
  at: 1500,
  sent: 3000,
  actor: "a",
  seq: 1,
  rate: 1,
  position: 1,
  state: "playing",
  serverTime: 10,
  relay: 0,
  age: 10,
};
const write: Packet = {
  ...frame,
  at: 1200,
  sent: 1200,
  up: true,
  type: "playback:update",
};
test("accepted updates require a matching sender and sequence in the current window", () => {
  assert.equal(traffic([write], [frame], 1000).length, 1);
  const delta = { ...frame, type: "room:playback-updated" };
  assert.equal(traffic([write], [delta], 1000).length, 1);
  assert.ok(delayed(delta, 1500));
  for (const change of [
    { actor: "b" },
    { seq: 0 },
    { sent: 0 },
    { at: 900 },
    { type: "room:joined" },
  ])
    assert.throws(
      () => traffic([write], [{ ...frame, ...change }], 1000),
      /broadcast/,
    );
  assert.throws(() => traffic([write, write], [frame], 1000), /stale/);
});
test("long windows only admit spaced passive heartbeats at the base rate", () => {
  const beat = { ...write, at: 3300 };
  assert.ok(onlyHeartbeats([beat, { ...beat, at: 5400 }], 1000, 1));
  for (const change of [
    { intent: "explicit-seek" },
    { state: "paused" },
    { rate: 3 },
    { at: 1200 },
  ]) {
    assert.throws(
      () => traffic([write], [frame, { ...beat, ...change }], 1000, 1),
      /reverse/,
    );
  }
  assert.ok(!onlyHeartbeats([beat, beat], 1000, 1));
  assert.throws(() => traffic([write], [frame, beat], 1000), /reverse/);
});
test("v6 compares elapsed durations only on a single connection and actor", () => {
  const next = {
    ...frame,
    seq: 2,
    relay: 2000,
    sent: 4990,
    age: 0,
    position: 3,
    serverTime: 6010,
  };
  assert.deepEqual(intervals(frame, next), {
    relay: 2000,
    arrival: 2000,
    media: 2000,
    wall: 6000,
  });
  for (const change of [
    { connection: 2 },
    { actor: "b" },
    { seq: 1 },
    { rate: 1.5 },
    { relay: undefined },
    { age: undefined },
  ])
    assert.throws(() => intervals(frame, { ...next, ...change }));
  assert.ok(delayed(frame, 1500));
  for (const change of [
    { up: true },
    { sent: 0 },
    { type: "sync:pong" },
    { at: 1501 },
  ])
    assert.ok(!delayed({ ...frame, ...change }, 1500));
});
test(
  "relay preserves frame order on recovery and never archives wire payloads",
  { timeout: 5000 },
  async () => {
    const run = await createRun();
    await withRun(run, async () => {
      const backend = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(backend, "listening");
      run.defer(
        () => new Promise<void>((resolve) => backend.close(() => resolve())),
      );
      const address = backend.address();
      assert.ok(address && typeof address !== "string");
      const origin = "chrome-extension://" + "a".repeat(32);
      const network = await link(run, "ws://127.0.0.1:" + address.port, origin);
      const connected = once(backend, "connection");
      const client = new WebSocket(network.url, { origin });
      run.defer(() => client.terminate());
      const [socket] = await connected;
      const received: number[] = [];
      const all = new Promise<void>((resolve) =>
        client.on("message", (data) => {
          received.push(JSON.parse(data.toString()).payload.playback.seq);
          if (received.length === 3) resolve();
        }),
      );
      const send = (seq: number) =>
        socket.send(
          JSON.stringify({
            type: "room:state",
            payload: { memberToken: "excluded-value", playback: { seq } },
          }),
        );
      network.delay(80);
      send(1);
      await until(() => network.packets.length, "first queued frame", 1500);
      network.delay();
      send(2);
      send(3);
      await bounded(all, "three deliveries", 1500);
      assert.deepEqual(received, [1, 2, 3]);
      assert.ok(!JSON.stringify(network.packets).includes("excluded-value"));
    });
  },
);

test("each weak mode needs its own ordered delivery pattern", () => {
  const packet = (at: number, lag: number): Packet => ({
    ...frame,
    at,
    sent: at + lag,
  });
  const modes = {
    spike: [packet(0, 1400), packet(1000, 400), packet(3000, 20)],
    sustained: [packet(0, 1500), packet(1000, 1500), packet(3000, 1500)],
    jitter: [packet(0, 1500), packet(1000, 500), packet(3000, 870)],
    backlog: [packet(0, 5000), packet(1000, 4000), packet(3000, 2000)],
  };
  for (const mode of ["spike", "sustained", "jitter", "backlog"] as const) {
    for (const [name, packets] of Object.entries(modes)) {
      assert.equal(matchesDelay(mode, packets), mode === name);
    }
    assert.ok(!matchesDelay(mode, modes[mode].slice(0, 1)));
  }
  assert.ok(!matchesDelay("backlog", [packet(0, 5000), packet(5200, 20)]));
});
test("seek needs an explicit five-second jump over natural advance", () => {
  const jump = { ...frame, intent: "explicit-seek", at: 6000, position: 11 };
  assert.ok(explicitSeek(jump, 1, 1000, true, 1));
  assert.ok(!explicitSeek({ ...jump, position: 6 }, 1, 1000, true, 1));
  assert.ok(!explicitSeek({ ...jump, intent: undefined }, 1, 1000, true, 1));
  assert.ok(explicitSeek({ ...jump, position: 6 }, 1, 1000, false, 1));
});
test("catching the peer by rewinding or waiting cannot prove fast-forward", () => {
  function sample(at: number, time: number): Pair {
    const player = {
      at,
      time,
      rate: 1,
      paused: false,
      ready: 4,
      seeking: false,
      muted: true,
      url: "local",
    };
    return { at, duration: 1, owner: player, member: { ...player } };
  }
  const before = sample(0, 5);
  const jump = { ...frame, at: 1000, sent: 1010, position: 8 };
  assert.ok(followedJump(before, sample(1500, 8.5), jump, 1000, 1));
  assert.ok(!followedJump(before, sample(3000, 8), jump, 1000, 1));
  assert.ok(!followedJump(before, sample(4100, 11.1), jump, 1000, 1));
  const seeking = sample(1500, 8.5);
  seeking.member.seeking = true;
  assert.ok(!followedJump(before, seeking, jump, 1000, 1));
});
