import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { until } from "../../../bench/spike/runtime.mjs";
import { video, type Lab } from "./lab.js";
import { stableWindow, timing } from "./oracles.js";

export async function verifyPausedScrub(
  l: Lab,
  inspect: Awaited<ReturnType<Lab["start"]>>,
) {
  const read = await l.reader();
  const page = l.owner.page;
  await page.evaluate(() => {
    const range = document.createElement("input");
    range.type = "range";
    range.max = "35";
    range.value = "0";
    range.style.cssText = "display:block;width:366px";
    range.oninput = (event) => {
      if (event.isTrusted)
        document.querySelector("video")!.currentTime = range.valueAsNumber;
    };
    document.querySelector(".bpx-player-container")!.append(range);
  });
  const box = await page.locator('input[type="range"]').boundingBox();
  assert.ok(box);
  // Chromium's native slider has a 16px thumb and 350px of travel.
  const x = (time: number) => box.x + 8 + time * 10;
  const y = box.y + box.height / 2;

  for (const [from, ...targets] of [
    [0, 5],
    [5, 35],
    [35, 10],
    [10, 30, 15],
  ]) {
    const target = targets.at(-1)!;
    const start = l.links.owner.packets.length;
    const release = l.links.owner.holdUplink();
    try {
      if (!from) await page.mouse.click(x(target), y);
      else {
        let current = from;
        for (const next of targets) {
          await page.mouse.move(x(current), y);
          await page.mouse.down();
          await page.mouse.move(x(next), y, { steps: 8 });
          await page.mouse.up();
          current = next;
        }
      }
      await wait(200);
      assert.equal((await read()).owner.time, target);
      assert.ok(
        l.links.owner.packets
          .slice(start)
          .some((p) => p.up && p.intent === "explicit-seek" && !p.sent),
      );
    } finally {
      release();
    }
    const steady = stableWindow({
      playing: false,
      rate: 1,
      url: video.url,
    });
    await until(
      async () => {
        const pair = await read();
        return (
          steady(pair) &&
          pair.owner.time === target &&
          pair.member.time === target
        );
      },
      "both paused at " + target,
      timing.timeout,
    );
    const playback = (await inspect()).room.playback;
    assert.equal(playback?.playState, "paused");
    assert.equal(playback.currentTime, target);
    const writes = l.links.owner.packets
      .slice(start)
      .filter((p) => p.up && p.type === "playback:update");
    assert.ok(writes.length > 0 && writes.length <= timing.maxUpdates);
  }
}
