import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { other, video, type Lab, type Side } from "./lab.js";
import { isPlaybackFrame, type Packet } from "./link.js";
import { stableWindow, timing } from "./oracles.js";
import { mountScrubber } from "./paused-scrub.js";

export const seekKey = "concurrency.seek-vs-progress";

// Either player may be supplying the next heartbeat. Queue it and let the
// opposite player drag back before forwarding both writes in the same turn.
export async function crossedSeek(
  l: Lab,
  inspect: Awaited<ReturnType<Lab["start"]>>,
) {
  const read = await l.reader();
  await l.ops.operation(seekKey, async (check) => {
    const release = {
      owner: l.links.owner.holdUplink(),
      member: l.links.member.holdUplink(),
    };
    const queued = (side: Side, intent?: string) =>
      l.links[side].packets.find(
        (p) =>
          p.up &&
          p.type === "playback:update" &&
          !p.sent &&
          p.state === "playing" &&
          p.intent === intent,
      );
    let beat: Packet, seek: Packet;
    let source: Side = "owner";
    try {
      source = await until(
        () => (["owner", "member"] as const).find((side) => queued(side)),
        "ordinary progress in flight",
        timing.maxHeartbeatGap,
      );
      beat = queued(source)!;
      const controller = other(source);
      const page = l[controller].page;
      const start = Math.floor((await read())[controller].time);
      assert.ok(start > 10 && start <= 35);
      const { x, y } = await mountScrubber(page, start);
      await page.mouse.move(x(start), y);
      await page.mouse.down();
      await page.mouse.move(x(5), y);
      await page.mouse.up();
      seek = await until(
        () => queued(controller, "explicit-seek"),
        "trusted backward seek",
        timing.seekTimeout,
      );
      await check(
        "initiator-visible",
        Math.abs((await read())[controller].time - 5) < timing.playing,
      );
    } finally {
      release[source]();
      release[other(source)]();
    }
    await check(
      "progress-in-flight",
      !!beat.actor &&
        !!seek.actor &&
        beat.actor !== seek.actor &&
        Number.isSafeInteger(seek.seq) &&
        beat.at < seek.at &&
        seek.at < beat.sent &&
        beat.sent <= seek.sent &&
        (beat.position ?? 0) - (seek.position ?? Infinity) > 10,
    );
    await check(
      "seek-broadcast",
      await until(
        () =>
          l.links[source].packets.some(
            (p) =>
              !p.up &&
              isPlaybackFrame(p) &&
              p.sent >= seek.sent &&
              p.actor === seek.actor &&
              p.seq === seek.seq &&
              p.intent === "explicit-seek" &&
              Math.abs((p.position ?? NaN) - 5) < timing.playing,
          ),
        "accepted backward seek",
        timing.seekTimeout,
      ),
    );
    const steady = stableWindow({ playing: true, rate: 1, url: video.url });
    const end = await until(
      async () => {
        const pair = await read();
        return steady(pair) && pair;
      },
      "converged after backward seek",
      timing.seekTimeout,
    );
    const expected = 5 + (end.at - seek.at) / 1000;
    l.observations.backwardSeek = {
      source,
      progressAt: beat.at,
      seekAt: seek.at,
      releasedAt: beat.sent,
    };
    await check(
      "peer-result",
      Math.abs(end[source].time - expected) < timing.playing,
    );
    const playback = (await inspect()).room.playback;
    await check(
      "stability-window",
      end.at - seek.at <= timing.seekTimeout &&
        playback?.playState === "playing" &&
        playback.currentTime >= 5 - timing.playing &&
        playback.currentTime <= expected + timing.playing,
    );
  });
}
