import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { until } from "../../../bench/spike/runtime.mjs";
import { video, type Lab } from "./lab.js";
import { stableWindow, timing } from "./oracles.js";

export async function mountScrubber(page: Lab["owner"]["page"], start: number) {
  await page.evaluate((start) => {
    const range = document.createElement("input");
    range.type = "range";
    range.max = "35";
    range.step = "0.1";
    range.value = String(start);
    range.style.cssText = "display:block;width:366px";
    range.oninput = (event) => {
      if (event.isTrusted) {
        range.dataset.moved = "yes";
        const time = (range.valueAsNumber * 35) / Number(range.max);
        const video = document.querySelector("video")!;
        if (range.dataset.deferred) {
          event.stopPropagation();
          requestAnimationFrame(() => {
            video.currentTime = time;
          });
        } else video.currentTime = time;
      }
    };
    document.querySelector(".bpx-player-container")!.append(range);
  }, start);
  const box = await page.locator('input[type="range"]').boundingBox();
  assert.ok(box);
  // Chromium's native slider has a 16px thumb and 350px of travel.
  const x = (time: number) => box.x + 8 + time * 10;
  const y = box.y + box.height / 2;

  return { x, y };
}

export async function verifyPausedScrub(
  l: Lab,
  inspect: Awaited<ReturnType<Lab["start"]>>,
) {
  const read = await l.reader();
  const page = l.owner.page;
  const { x, y } = await mountScrubber(page, 0);

  for (const {
    from,
    targets,
    pauseAfter,
    steps = 8,
    stepDelay = 0,
    holdBefore = 0,
    deferred = false,
  } of [
    { from: 0, targets: [5] },
    { from: 5, targets: [35] },
    { from: 35, targets: [10] },
    { from: 10, targets: [30, 15] },
    { from: 15, targets: [30], pauseAfter: 40 },
    { from: 30, targets: [5], pauseAfter: 320, steps: 120, holdBefore: 1500 },
    {
      from: 5,
      targets: [15],
      pauseAfter: 40,
      steps: 18,
      stepDelay: 135,
      holdBefore: 1500,
      deferred: true,
    },
  ]) {
    const target = targets.at(-1)!;
    if (pauseAfter) {
      await l.player.control("Play");
      await wait(2300);
      const pair = await read();
      assert.ok(!pair.owner.paused && !pair.member.paused);
    }
    if (holdBefore) {
      // Press the thumb itself. No seek occurs until after gesture grace.
      const range = page.locator('input[type="range"]');
      await range.evaluate(
        (element: HTMLInputElement, { from, deferred }) => {
          // The control's units need not be seconds.
          element.max = "100";
          element.step = "any";
          element.value = String((from * 100) / 35);
          if (deferred) element.dataset.deferred = "yes";
          delete element.dataset.moved;
        },
        { from, deferred },
      );
      await page.mouse.move(x(from), y);
      await page.mouse.down();
      await wait(holdBefore);
      assert.equal(await range.getAttribute("data-moved"), null);
    }
    const start = l.links.owner.packets.length;
    let expected = target;
    const release = l.links.owner.holdUplink();
    try {
      if (!from) await page.mouse.click(x(target), y);
      else {
        let current = from;
        for (const next of targets) {
          if (!holdBefore) {
            await page.mouse.move(x(current), y);
            await page.mouse.down();
          }
          if (stepDelay) {
            for (let i = 1; i <= steps; i++) {
              await page.mouse.move(
                x(current + ((next - current) * i) / steps),
                y,
              );
              await wait(stepDelay);
            }
          } else await page.mouse.move(x(next), y, { steps });
          await page.mouse.up();
          current = next;
        }
      }
      if (pauseAfter) {
        await wait(pauseAfter);
        await l.player.control("Pause");
      }
      await wait(pauseAfter ? 240 : 200);
      const { owner } = await read();
      assert.ok(owner.paused);
      if (pauseAfter) {
        // Playback advances between the slider release and the pause click.
        assert.ok(Math.abs(owner.time - target) < 1);
        expected = owner.time;
      }
      assert.equal(owner.time, expected);
      const held = l.links.owner.packets
        .slice(start)
        .filter((p) => p.up && p.type === "playback:update" && !p.sent);
      if (!deferred) assert.ok(held.some((p) => p.intent === "explicit-seek"));
      if (pauseAfter) assert.ok(held.some((p) => p.state === "paused"));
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
          pair.owner.time === expected &&
          (pauseAfter
            ? Math.abs(pair.member.time - expected) < timing.paused
            : pair.member.time === expected)
        );
      },
      "both paused at " + target,
      timing.timeout,
    );
    const checkRoom = async () => {
      const playback = (await inspect()).room.playback;
      assert.equal(playback?.playState, "paused");
      assert.equal(playback.currentTime, expected);
    };
    await checkRoom();
    if (pauseAfter) {
      // Observe beyond the local seek guard and the next peer heartbeat.
      const plays = () =>
        Promise.all(
          [page, l.member.page].map((p) => p.evaluate("audit.plays")),
        );
      const before = await plays();
      await wait(7000);
      assert.deepEqual(await plays(), before);
      const pair = await read();
      assert.ok(pair.owner.paused && pair.member.paused);
      assert.equal(pair.owner.time, expected);
      assert.ok(Math.abs(pair.member.time - expected) < timing.paused);
      await checkRoom();
    }
    const writes = l.links.owner.packets
      .slice(start)
      .filter((p) => p.up && p.type === "playback:update");
    assert.ok(writes.length > 0 && writes.length <= timing.maxUpdates);
  }
}
