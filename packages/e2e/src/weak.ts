import assert from "node:assert/strict";
import { recoveryTime } from "../../../bench/lib/playback-measurement.mjs";
import { until } from "../../../bench/spike/runtime.mjs";
import { drive, verifyControl, onlyHeartbeats } from "./control.js";
import { experiment, video, other, type Lab, type Side } from "./lab.js";
import { stableWindow, timing, type Pair } from "./oracles.js";
import { isPlaybackFrame, type Packet } from "./link.js";

export function delayed(f: Packet, ms: number) {
  return !f.up && isPlaybackFrame(f) && !!f.actor && f.sent - f.at >= ms;
}
export function intervals(a: Packet, b: Packet) {
  if (
    a.connection !== b.connection ||
    a.actor !== b.actor ||
    a.seq === b.seq ||
    a.rate !== b.rate ||
    a.state !== "playing" ||
    b.state !== "playing"
  )
    throw Error("Incomparable playback frames");
  const diff = {
    relay: b.relay! - a.relay!,
    arrival: b.sent - b.age! - (a.sent - a.age!),
    media: (1000 * (b.position! - a.position!)) / b.rate!,
    wall: b.serverTime! - a.serverTime!,
  };
  assert.ok(
    Object.values(diff).every(Number.isFinite) &&
      diff.relay > 0 &&
      diff.media > 0,
    "invalid v6 timing",
  );
  return diff;
}
export async function measure(
  l: Lab,
  side: Side,
  position: number,
  eventStart: number,
  action?: string,
) {
  const samples = l.samples.slice(position);
  const errors = samples
    .map((p) => Math.abs(p.owner.time - p.member.time))
    .sort((a, b) => a - b);
  const events: string[] = await l[side].page.evaluate(
    "audit.events.slice(" + eventStart + ")",
  );
  const count = (name: string) => events.filter((e) => e === name).length;
  const result = {
    p95: errors[Math.floor(errors.length * 0.95)],
    peak: errors.at(-1)!,
    seeks: count("seeking"),
    flips: count("play") + count("pause"),
    rates: count("ratechange"),
  };
  l.observations[side + "-" + (action ?? "continuous")] = result;
  const limit = action === "seek" ? 6 : action ? 2.5 : 1.2;
  assert.ok(
    result.peak <= limit &&
      result.seeks <= (action === "seek" ? 6 : 4) &&
      result.rates <= 16 &&
      result.flips <= timing.maxFlips &&
      (action !== undefined || result.p95 <= timing.playing),
    "excessive drift or correction",
  );
}
const recovery = (p: Pair) => ({
  atMs: p.at,
  a: { ...p.owner, readyState: p.owner.ready },
  b: { ...p.member, readyState: p.member.ready },
  driftMs: (p.owner.time - p.member.time) * 1000,
});
export async function recover(
  l: Lab,
  read: Awaited<ReturnType<Lab["reader"]>>,
  stopped: number,
) {
  const steady = stableWindow({ playing: true, rate: 1, url: video.url });
  const idx = l.samples.length;
  return until(
    async () => {
      const p = await read();
      const elapsed = recoveryTime(l.samples.slice(idx).map(recovery), stopped);
      if (!steady(p) || elapsed === null) return false;
      l.observations.recoveryMs = elapsed;
      return p;
    },
    "continuous recovery",
    15000,
  );
}
const modes = ["spike", "backlog", "sustained", "jitter"] as const;
type Mode = (typeof modes)[number];

// Use deliveries observed during injection, including follow-up heartbeats
// held behind the queue head. A single slow packet cannot establish a mode.
export function matchesDelay(mode: Mode, frames: Packet[]) {
  const [first, second, third] = frames;
  if (
    !first ||
    !second ||
    frames.some(
      (p, i) =>
        !delayed(p, 0) ||
        p.state !== "playing" ||
        p.connection !== first.connection ||
        (i > 0 && p.sent < frames[i - 1].sent),
    )
  )
    return false;
  const lag = (p: Packet) => p.sent - p.at;
  switch (mode) {
    case "backlog":
      return (
        lag(first) >= 4900 &&
        second.at < first.sent &&
        lag(second) > 500 &&
        second.sent - first.sent < 150
      );
    case "spike":
      return (
        lag(first) >= 1350 &&
        lag(first) < 1600 &&
        frames.slice(1).every((p) => lag(p) < 1200) &&
        frames.slice(1).some((p) => lag(p) < 200)
      );
    case "sustained":
      return frames.every((p) => lag(p) >= 1450 && lag(p) < 1800);
    case "jitter":
      // The second frame can inherit part of the first delay (FIFO).
      return (
        !!third &&
        lag(first) >= 1450 &&
        lag(second) < 1200 &&
        lag(third) >= 820 &&
        lag(third) < 1100
      );
  }
}
export const weak = modes.map((mode) => {
  const key = "playback.weak." + mode;
  const step = "playback.relay.clock-step";
  return experiment(
    "weak-" + mode,
    [key, ...(mode === "sustained" ? [step] : [])],
    async (l) => {
      await l.start();
      await drive(l, "owner", "Play", true, 1);
      const read = await l.reader(),
        network = l.links.member;
      const baseline = network.packets
        .filter((f) => f.state === "playing" && !f.up)
        .at(-1)!;
      const idx = l.samples.length;
      await l.ops.operation(key, async (check) => {
        const start = performance.now();
        const eventStart: number = await l.member.page.evaluate(
          "audit.events.length",
        );
        network.delay(mode);
        if (mode === "sustained") l.clock.start(start);
        const required = mode === "jitter" || mode === "spike" ? 3 : 2;
        const frames = () =>
          network.packets.filter(
            (f) => !f.up && f.state === "playing" && f.at >= start && f.sent,
          );
        const injected: Packet[] = await until(
          async () => {
            await read();
            const packets = frames();
            return packets.length >= required && packets;
          },
          "delayed playback frame sequence",
          12000,
        );
        network.delay();
        const stopped = performance.now();
        const hit = injected[0];
        l.observations.delays = injected.map((p) => p.sent - p.at);
        await check("delayed-frame", matchesDelay(mode, injected));
        const end = await recover(l, read, stopped);
        await measure(l, "member", idx, eventStart);
        const times = intervals(baseline, hit);
        l.observations.intervals = times;
        await check(
          "initiator-visible",
          end.owner.time > l.samples[idx].owner.time,
        );
        await check(
          "peer-result",
          end.member.time > l.samples[idx].member.time,
        );
        await check("recovered", end.at - stopped <= 15000);
        const noEcho = onlyHeartbeats(network.packets, start, 1);
        await check(
          "stability-window",
          noEcho && frames().length <= timing.maxUpdates,
        );
        if (mode === "sustained")
          await l.ops.operation(step, async (proof) => {
            await proof("initiator-visible", times.wall - times.relay > 3500);
            await proof(
              "peer-result",
              Math.abs(times.media - times.relay) < 350 &&
                times.arrival - times.relay >= 1300,
            );
            await proof(
              "stability-window",
              noEcho &&
                Math.abs(end.member.time - end.owner.time) <= timing.playing,
            );
          });
      });
    },
  );
});

const actions = [
  ["pause", "Pause", false, 1],
  ["resume", "Play", true, 1],
  ["seek", "Seek", true, 1],
  ["set-rate", "Rate", true, 1.5],
] as const;
function delayedControls(side: Side) {
  const prefix = "playback.weak." + side + ".";
  return experiment(
    "weak-" + side,
    actions.map(([key]) => prefix + key),
    async (l) => {
      await l.start();
      await drive(l, side, "Play", true, 1);
      const target = other(side);
      for (const [name, button, playing, rate] of actions) {
        await l.ops.operation(prefix + name, async (check) => {
          const idx = l.samples.length;
          const eventStart: number = await l[target].page.evaluate(
            "audit.events.length",
          );
          l.links[target].delay("sustained");
          const result = await drive(
            l,
            side,
            button,
            playing,
            rate,
            18000,
            () => l.links[target].delay(),
          );
          await check("delayed-frame", delayed(result.frame, 1450));
          await verifyControl(check, result);
          await measure(l, target, idx, eventStart, name);
          l.observations[name + "-recoveryMs"] =
            result.end.at - result.frame.sent;
          await check("recovered", result.end.at - result.frame.sent < 17000);
        });
      }
    },
    65,
  );
}
export const delayedRoles = [
  delayedControls("owner"),
  delayedControls("member"),
];
