import { until } from "../../../bench/spike/runtime.mjs";
import { drive, onlyHeartbeats } from "./control.js";
import { experiment, video, type Side } from "./lab.js";
import { isPlaybackFrame, type Packet } from "./link.js";
import { timing, type Pair } from "./oracles.js";
import { delayed, measure, recover } from "./weak.js";
import { crossedSeek, seekKey } from "./crossed-seek.js";

const period = 10500;
const burst = 4450;
const lag = 3200;
const duration = 2 * period;
const sides = ["owner", "member"] as const;

export function periodicDelay(elapsed: number) {
  return elapsed >= 0 && elapsed < duration && elapsed % period < burst
    ? lag
    : 20;
}

// An ordered queue may hold a later frame past the end of the burst.
// Each cycle must contain a delayed progress frame and a prompt delivery.
export function periodicDeliveries(packets: Packet[], start: number) {
  const frames = packets.filter(
    (p) =>
      !p.up && isPlaybackFrame(p) && p.at >= start && p.at < start + duration,
  );
  if (
    frames.some(
      (p, i) =>
        !p.actor ||
        p.intent ||
        p.state !== "playing" ||
        p.connection !== frames[0].connection ||
        !Number.isFinite(p.sent) ||
        p.sent <= 0 ||
        p.sent < p.at ||
        (i > 0 && p.sent < frames[i - 1].sent),
    )
  )
    return false;
  return [start, start + period].every(
    (at) =>
      frames.some(
        (p) =>
          p.at >= at &&
          p.at < at + burst &&
          delayed(p, lag - 10) &&
          p.sent - p.at < lag + 300,
      ) &&
      frames.some(
        (p) => p.at >= at + burst && p.at < at + period && p.sent - p.at < 200,
      ),
  );
}

// A player can rewind alongside its peer with nearly zero inter-player
// drift. Never discard a pair just because a seek is in progress.
export function forwardPlayback(samples: Pair[], side: Side) {
  return (
    samples.length >= 2 &&
    samples.every((sample, i) => {
      const p = sample[side];
      const prior = samples[i - 1];
      return (
        p.url === video.url &&
        !p.paused &&
        Number.isFinite(p.time) &&
        sample.duration <= timing.maxSkew &&
        (!prior ||
          (sample.at > prior.at &&
            sample.at - prior.at <= timing.maxGap &&
            prior[side].time - p.time <= 1))
      );
    })
  );
}

const key = "playback.weak.periodic";
export const periodic = experiment(
  "weak-periodic",
  [key, seekKey],
  async (l) => {
    const inspect = await l.start();
    await drive(l, "owner", "Play", true, 1);
    const read = await l.reader();
    await l.ops.operation(key, async (check) => {
      const events = await Promise.all(
        sides.map((side) =>
          l[side].page.evaluate<number>("audit.events.length"),
        ),
      );
      const idx = l.samples.length;
      const before = await read();
      const start = performance.now();
      const delay = (at: number) => periodicDelay(at - start);
      for (const side of sides) l.links[side].delay(delay);
      try {
        await until(
          async () => (await read()).at >= start + duration,
          "two periods of simultaneous downstream backlog",
          duration + 1500,
        );
      } finally {
        for (const side of sides) l.links[side].delay();
      }
      const stopped = performance.now();
      const end = await recover(l, read, stopped);
      const samples = l.samples.slice(idx);
      l.observations.periodic = { start, stopped, period, burst, lag };
      await check(
        "delayed-frame",
        sides.every((side) => periodicDeliveries(l.links[side].packets, start)),
      );
      for (const [i, side] of sides.entries()) {
        await check(side + "-no-rewind", forwardPlayback(samples, side));
        await measure(l, side, idx, events[i]);
      }
      await check(
        "initiator-visible",
        end.owner.time > before.owner.time + duration / 1000,
      );
      await check(
        "peer-result",
        end.member.time > before.member.time + duration / 1000,
      );
      await check("recovered", end.at - stopped <= 15000);
      await check(
        "stability-window",
        sides.every((side) => {
          const { packets, connections } = l.links[side];
          const previous = packets
            .filter((p) => p.up && p.type === "playback:update" && p.at < start)
            .at(-1);
          return (
            connections === 1 &&
            onlyHeartbeats(
              packets.filter((p) => p.at >= start),
              previous?.at ?? start,
              1,
            )
          );
        }),
      );
    });
    await crossedSeek(l, inspect);
  },
);
