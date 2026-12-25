import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { other, video, type Side, type Lab, type Check } from "./lab.js";
import { isPlaybackFrame, type Packet } from "./link.js";
import { stableWindow, timing, type Expected } from "./oracles.js";

export const controls = [
  ["play", "Play", true, 1],
  ["seek", "Seek", true, 1],
  ["set-rate", "Rate", true, 1.5],
  ["pause", "Pause", false, 1.5],
] as const;

// Once remote suppression expires, either player may supply periodic
// timeupdate heartbeats. Reject control echoes and bursts even in long runs.
export function onlyHeartbeats(
  received: Packet[],
  start: number,
  rate: number,
) {
  const writes = received.filter(
    (f) => f.up && f.at >= start && f.type === "playback:update",
  );
  return (
    writes.length <= timing.maxUpdates &&
    writes.every(
      (f, i) =>
        !f.intent &&
        f.state === "playing" &&
        f.rate === rate &&
        f.at - (writes[i - 1]?.at ?? start) >= 1800,
    )
  );
}
export function traffic(
  sent: Packet[],
  received: Packet[],
  start: number,
  passiveRate?: number,
) {
  const writes = sent.filter(
    (f) => f.up && f.at >= start && f.type === "playback:update",
  );
  const reverse = received.filter(
    (f) => f.up && f.at >= start && f.type === "playback:update",
  );
  assert.ok(
    writes.length > 0 && writes.length <= timing.maxUpdates,
    "missing update or message storm",
  );
  assert.ok(
    !reverse.length ||
      (passiveRate !== undefined &&
        onlyHeartbeats(reverse, start, passiveRate)),
    "unexpected reverse playback update",
  );
  for (const [i, w] of writes.entries()) {
    assert.ok(
      w.actor &&
        Number.isSafeInteger(w.seq) &&
        w.seq! > (writes[i - 1]?.seq ?? -1),
      "stale outbound sequence",
    );
  }
  const matches = received.filter(
    (f) =>
      !f.up &&
      f.at >= start &&
      f.sent > 0 &&
      isPlaybackFrame(f) &&
      writes.some((w) => w.actor && f.actor === w.actor && w.seq === f.seq),
  );
  assert.ok(
    matches.length > 0 && matches.length <= timing.maxUpdates * 2,
    "missing matching broadcast or room state storm",
  );
  return matches;
}
export function explicitSeek(
  f: Packet,
  before: number,
  at: number,
  playing: boolean,
  rate: number,
) {
  const advance = playing ? ((f.at - at) * rate) / 1000 : 0;
  return (
    f.intent === "explicit-seek" &&
    f.at >= at &&
    Math.abs((f.position ?? NaN) - before - advance - 5) <= timing.playing
  );
}
export async function drive(
  l: Lab,
  side: Side,
  button: "Play" | "Pause" | "Seek" | "Rate",
  playing: boolean,
  rate: number,
  timeout = timing.timeout,
  restore?: () => void,
) {
  const delayed = !!restore;
  const read = await l.reader();
  const before = await read();
  const start = performance.now();
  await l.control(side).control(button);
  const target: Expected = {
    playing,
    rate,
    url: video.url,
    minimum: button === "Seek" ? before[side].time + 4.8 : undefined,
  };
  const resultFrame = (f: Packet) =>
    !f.up &&
    isPlaybackFrame(f) &&
    f.at >= start &&
    f.sent > 0 &&
    f.rate === rate &&
    f.state === (playing ? "playing" : "paused") &&
    (button !== "Seek" ||
      explicitSeek(f, before[side].time, before.at, playing, rate)) &&
    (button !== "Rate" || f.intent === "explicit-ratechange") &&
    l.links[side].packets.some(
      (w) =>
        w.up &&
        w.type === "playback:update" &&
        w.at >= start &&
        w.actor === f.actor &&
        w.seq === f.seq &&
        w.intent === f.intent,
    );
  const steady = stableWindow(target);
  const end = await until(
    async () => {
      const current = await read();
      if (
        restore &&
        l.links[other(side)].packets.some(
          (f) => resultFrame(f) && f.sent - f.at >= 1450,
        )
      ) {
        restore();
        restore = undefined;
      }
      return !restore && steady(current) && current;
    },
    side + " " + button + " convergence",
    timeout,
  );
  const matches = traffic(
    l.links[side].packets,
    l.links[other(side)].packets,
    start,
    delayed && playing ? rate : undefined,
  );
  const frame = matches.find(resultFrame);
  assert.ok(frame, "no broadcast for expected action");
  return { start, end, frame, side, rate, playing };
}
export async function verifyControl(
  check: Check,
  result: Awaited<ReturnType<typeof drive>>,
) {
  const { end, side, playing, rate, start } = result;
  await check(
    "initiator-visible",
    end[side].paused !== playing && end[side].rate === rate,
  );
  await check(
    "peer-result",
    end[other(side)].paused !== playing && end[other(side)].rate === rate,
  );
  await check("stability-window", end.at - start >= timing.window);
}
