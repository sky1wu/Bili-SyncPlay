import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { experiment, video } from "./lab.js";
import { stableWindow, timing } from "./oracles.js";
import { traffic } from "./control.js";

import type { Pair } from "./oracles.js";
import { isPlaybackFrame, type Packet } from "./link.js";

export function followedJump(
  before: Pair,
  sample: Pair,
  jump: Packet,
  released: number,
  base: number,
) {
  const { member, owner, at } = sample;
  const natural = before.member.time + ((at - before.at) * base) / 1000;
  const expected = (jump.position ?? NaN) + ((at - jump.at) * base) / 1000;
  return (
    jump.sent > 0 &&
    at >= jump.sent &&
    at - released <= timing.seekTimeout &&
    sample.duration <= timing.maxSkew &&
    !member.paused &&
    !member.seeking &&
    member.ready >= 3 &&
    member.rate === base &&
    member.time > natural + timing.playing &&
    Math.abs(member.time - expected) <= timing.playing &&
    Math.abs(owner.time - member.time) <= timing.playing
  );
}

const key = "playback.user.hold-fast-forward";
export const hold = experiment("hold", [key], async (l) => {
  const inspect = await l.start();
  const read = await l.reader();
  const { owner, member } = l.links;
  await l.player.control("Play");
  await until(async () => (await read()).member.time > 1.5, "primed");
  await l.player.control("Pause");
  const settled = stableWindow({ url: video.url, rate: 1, playing: false });
  await until(async () => settled(await read()), "paused");
  owner.delay(670);
  await l.peer().control("Play");
  await until(async () => !(await read()).owner.paused, "delayed play");
  owner.delay();
  const before = await until(async () => {
    const pair = await read();
    const drift = pair.member.time - pair.owner.time;
    return (
      drift > 0.45 &&
      drift < 0.9 &&
      pair.owner.rate > 1 &&
      pair.owner.rate < 1.17 &&
      pair
    );
  }, "active rate-only correction");
  const base = (await inspect()).room.playback?.playbackRate;
  assert.equal(base, 1);
  await l.ops.operation(key, async (check) => {
    const start = performance.now();
    const keyboard = l.owner.page.keyboard;
    const down = () => keyboard.down("ArrowRight");
    await down();
    let held;
    try {
      held = await until(
        async () => {
          await down();
          const p = await read();
          return (
            p.owner.rate === 3 &&
            p.owner.time - before.owner.time >
              (p.at - before.at) / 1000 + 2.25 &&
            p
          );
        },
        "trusted 3x fast forward",
        1900,
      );
    } finally {
      await keyboard.up("ArrowRight");
    }
    const released = performance.now();
    const gesture: {
      peak: number;
      repeats: number;
      saved: number;
      restored: number;
    } = await l.owner.page.evaluate("audit.hold");
    l.observations.gesture = { ...gesture, base, start, released, before };
    await check(
      "temporary-3x",
      gesture.peak === 3 &&
        gesture.repeats > 1 &&
        gesture.saved === before.owner.rate,
    );
    await check(
      "initiator-visible",
      held.owner.rate === 3 && gesture.restored === gesture.saved,
    );
    const accepted = () =>
      member.packets.filter(
        (p) =>
          !p.up &&
          isPlaybackFrame(p) &&
          p.at >= start &&
          p.sent &&
          p.actor ===
            owner.packets.find((f) => f.up && f.type === "video:share")?.actor,
      );
    const advanced = () =>
      accepted().find(
        (p) =>
          (p.position ?? 0) - before.owner.time >
          (p.at - before.at) / 1000 + 1.8,
      );
    const steady = stableWindow({ url: video.url, rate: base, playing: true });
    let followed = false;
    const end = await until(
      async () => {
        const p = await read();
        assert.ok(
          accepted().every((f) => f.rate === base),
          "room base rate polluted",
        );
        const jump = advanced();
        if (p.at - released > 900 && !jump)
          throw Error("no timely forward jump");
        if (jump && followedJump(before, p, jump, released, base))
          followed = true;
        if (!followed && p.at - released > timing.seekTimeout)
          throw Error("peer missed fast-forward jump");
        return followed && steady(p) && p;
      },
      "hold position followed",
      21000,
    );
    const jump = advanced()!;
    await check(
      "base-rate",
      accepted().length > 0 && accepted().every((p) => p.rate === base),
    );
    await check(
      "position-followed",
      followed &&
        end.member.time >= jump.position! &&
        jump.at <= released + 900,
    );
    await check(
      "peer-result",
      end.member.rate === base &&
        Math.abs(end.owner.time - end.member.time) <= timing.playing,
    );
    await check(
      "base-rate-restored",
      end.owner.rate === base && end.member.rate === base,
    );
    await check(
      "stability-window",
      traffic(owner.packets, member.packets, start, base).length > 0,
    );
  });
});
