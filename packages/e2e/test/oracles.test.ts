import { smokeRequirements } from "../src/smoke.js";
import { Attempt, coverage } from "../src/evidence.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { RoomDetail } from "../../../server/src/admin/types.js";
import {
  matchesRoom,
  showsSharer,
  latePosition,
  accepted,
  checkTraffic,
  stableWindow,
  timing,
  type Pair,
  type Frame,
} from "../src/oracles.js";

const url = "https://www.bilibili.com/video/BV1xx411c710";
const snapshot: Frame = {
  side: "member",
  direction: "in",
  actorId: "sender",
  seq: 7,
  playState: "playing",
  playbackRate: 1.5,
  currentTime: 5,
  age: 2000,
  at: 1000,
};
const target = { playing: true, rate: 1.5, url };
function sample(at: number): Pair {
  const video = {
    time: 5 + (at / 1000) * 1.5,
    at,
    ready: 4,
    muted: true,
    seeking: false,
    paused: false,
    rate: 1.5,
    url,
  };
  return { at, duration: 5, owner: video, member: { ...video } };
}
test("a late click and ordinary heartbeats cannot prove a five second seek", () => {
  for (const rate of [1, 1.5]) {
    const seekFrom = sample(0);
    seekFrom.owner.rate = seekFrom.member.rate = rate;
    const expected = { ...target, rate, minimum: 9, seekFrom };
    const natural = stableWindow(expected),
      jump = stableWindow(expected);
    let settled = false;
    for (let at = 4500; at <= 5500; at += 100) {
      const current = sample(at);
      current.owner.rate = current.member.rate = rate;
      current.owner.time = current.member.time = 5 + (rate * at) / 1000;
      assert.equal(natural(structuredClone(current)), false);
      current.owner.time += 5;
      current.member.time += 5;
      settled = jump(current);
    }
    assert.ok(settled);
  }
});
test("the popup must show the exact sharer even when guest names collide", () => {
  const view = {
    members: ["Guest-123", "Guest-123"],
    owner: "Shared by Guest-123",
  };
  assert.equal(showsSharer(view, "Guest-123"), true);
  assert.equal(
    showsSharer({ ...view, owner: "由 Guest-123 共享" }, "Guest-123"),
    true,
  );
  assert.equal(
    showsSharer({ ...view, owner: "Shared by Guest-1234" }, "Guest-123"),
    false,
  );
  assert.equal(
    showsSharer({ ...view, members: ["Guest-456"] }, "Guest-123"),
    false,
  );
  assert.equal(showsSharer(view, undefined), false);
});

test("both popup and server must agree on members, video and current sharing identity", () => {
  const view = {
    room: "ROOM01",
    members: ["A", "B"],
    connected: true,
    joined: true,
    video: "BV1xx411c710",
    owner: "Shared by A",
  };
  const detail: RoomDetail = {
    room: {
      roomCode: view.room,
      createdAt: 1,
      lastActiveAt: 1,
      expiresAt: null,
      ownerMemberId: "A",
      ownerDisplayName: "A",
      memberCount: 2,
      isActive: true,
      sharedVideo: {
        videoId: view.video,
        url,
        title: "Test",
        sharedByMemberId: "A",
        sharedByDisplayName: "A",
      },
      playback: null,
    },
    members: view.members.map((name) => ({
      memberId: name,
      displayName: name,
      sessionId: name,
      joinedAt: 1,
      origin: null,
      remoteAddress: null,
    })),
    recentEvents: [],
  };
  assert.ok(matchesRoom(view, detail, view.video));
  for (const wrong of [
    { joined: false },
    { members: ["A", "A"] },
    { owner: "Shared by B" },
    { video: null },
    { connected: false },
  ]) {
    assert.ok(!matchesRoom({ ...view, ...wrong }, detail, view.video));
  }
  detail.room.sharedVideo!.sharedByMemberId = "B";
  assert.ok(!matchesRoom(view, detail, view.video));
});

test("the stable window starts over after gaps, decoder stalls or a wrong rate", () => {
  const inputs = Array.from({ length: 9 }, (_, i) => sample(i * 100));
  const normal = stableWindow(target);
  assert.deepEqual(inputs.map(normal), [
    false,
    false,
    false,
    false,
    false,
    false,
    false,
    true,
    true,
  ]);
  for (const problem of [
    { ready: 2 },
    { paused: true },
    { rate: 1 },
    { seeking: true },
    { time: 5.3 },
    { time: 1 },
    { url: "wrong" },
  ]) {
    const track = stableWindow(target);
    const result = inputs.map((p, i) =>
      track(i === 4 ? { ...p, member: { ...p.member, ...problem } } : p),
    );
    assert.ok(!result.some(Boolean));
  }
  const discontinuous = stableWindow(target);
  assert.ok(
    ![0, 100, 500, 600, 700]
      .map((at) => discontinuous(sample(at)))
      .some(Boolean),
  );
  assert.ok(!accepted({ ...sample(0), duration: timing.maxSkew + 1 }, target));
});
test("paused and seeked playback require the right state and position", () => {
  const pair = sample(0);
  assert.ok(!accepted(pair, { ...target, minimum: 9 }));
  assert.ok(!accepted(pair, { ...target, playing: false }));
  pair.owner.paused = pair.member.paused = true;
  const paused = { ...target, playing: false };
  assert.ok(accepted(pair, paused));
  pair.member.time += 0.2;
  assert.ok(!accepted(pair, paused));
});
test("age and local elapsed time must both be multiplied by the non-default rate", () => {
  const p = sample(1500);
  assert.equal(latePosition(snapshot, p.at), 8.75);
  const expected = { ...target, late: snapshot };
  for (const t of [5, 5.75, 7.5]) {
    p.owner.time = p.member.time = t;
    assert.ok(!accepted(p, expected));
  }
  p.owner.time = p.member.time = 8.75;
  assert.ok(accepted(p, expected));
  for (const f of [{ age: 0 }, { age: undefined }, { playbackRate: 1 }])
    assert.throws(() => latePosition({ ...snapshot, ...f }, 1500));
});
test("a synchronized final frame does not excuse duplicate broadcasts, feedback or a storm", () => {
  const sent: Frame = { ...snapshot, side: "owner", direction: "out" };
  const pairs = [sample(0), sample(100)];
  assert.deepEqual(checkTraffic([sent, snapshot], pairs), {
    updates: 1,
    snapshots: 1,
  });
  assert.throws(() => checkTraffic([sent, sent], pairs), /Repeated/);
  assert.throws(
    () => checkTraffic([sent, { ...sent, side: "member" }], pairs),
    /reverse/,
  );
  assert.throws(
    () =>
      checkTraffic(
        Array.from({ length: timing.maxUpdates + 1 }, (_, seq) => ({
          ...sent,
          seq,
        })),
        pairs,
      ),
    /storm/,
  );
  assert.throws(() => checkTraffic([snapshot], pairs), /No playback/);
  assert.throws(
    () =>
      checkTraffic(
        [sent],
        Array.from({ length: 6 }, (_, i) => {
          const p = sample(i * 100);
          p.member.paused = i % 2 === 1;
          return p;
        }),
      ),
    /oscillation/,
  );
});

test("removing seek from the journey cannot shrink the smoke contract", async () => {
  const required = smokeRequirements(false);
  assert.equal(required.length, 9);
  assert.equal(smokeRequirements(true).length, 5);
  const attempt = new Attempt({
    runId: "run",
    scenarioId: "journey",
    attemptId: "one",
  });
  for (const op of required) {
    if (op.operationKey === "playback.user.seek") continue;
    const execution = attempt.begin(op.operationKey);
    for (const key of op.requiredAssertionKeys)
      await execution.check(key, () => true);
  }
  assert.throws(
    () => coverage("run", attempt.executions, attempt.evidence, required),
    /Uncovered: playback.user.seek/,
  );
});
