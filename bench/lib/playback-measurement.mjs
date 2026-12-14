import { setTimeout as sleep } from "node:timers/promises";
import { summarizeLatencies } from "./stats.ts";

export function recoveryTime(samples, duration) {
  let since;
  let previous;
  for (const sample of samples) {
    if (sample.atMs < duration) continue;
    // The DOM can still report paused=false while the decoder is stalled.
    if (
      [sample.a, sample.b].some(
        (player) => player.paused || player.seeking || player.readyState < 3,
      ) ||
      Math.abs(sample.driftMs) > 450
    ) {
      since = undefined;
      previous = undefined;
      continue;
    }
    if (
      !previous ||
      sample.a.time <= previous.a.time ||
      sample.b.time <= previous.b.time
    ) {
      since = sample.atMs;
    }
    if (sample.atMs - since >= 2000) return since - duration;
    previous = sample;
  }
  return null;
}

function countEvents(events, elapsed) {
  const seeks = events.filter((e) => e.type === "seeking").length;
  const rateChanges = events.filter((e) => e.type === "ratechange").length;
  const perMinute = (n) => Number(((n * 60000) / elapsed).toFixed(2));
  return {
    seeks,
    rateChanges,
    seeksPerMinute: perMinute(seeks),
    ratesPerMinute: perMinute(rateChanges),
  };
}

async function observe(page) {
  await page.evaluate(() => {
    const v = document.querySelector("video");
    const start = performance.now();
    let rate = v.playbackRate;
    const events = [];
    window.observations = events;
    for (const type of [
      "seeking",
      "ratechange",
      "pause",
      "playing",
      "waiting",
    ]) {
      v.addEventListener(type, () => {
        // The extension writes defaultPlaybackRate and playbackRate together.
        if (type === "ratechange") {
          if (v.playbackRate === rate) return;
          rate = v.playbackRate;
        }
        events.push({
          type,
          atMs: Math.round(performance.now() - start),
          time: v.currentTime,
          rate: v.playbackRate,
        });
      });
    }
  });
}

export async function measure(players, relay, config) {
  const { scenario, duration, recovery, link } = config;
  const pages = players.map((p) => p.page);
  await Promise.all(pages.map(observe));
  const start = performance.now();
  config.clock?.start(start);
  relay.start({ ...config, start });
  const samples = [];
  const actions =
    scenario === "controls"
      ? [
          [800, "toggle"],
          [2400, "toggle"],
          [4000, "seek"],
          [6200, "rate"],
        ]
      : [];
  const clicks = [];
  while (performance.now() - start < duration + recovery) {
    if (actions.length && performance.now() - start >= actions[0][0]) {
      const [, id] = actions.shift();
      await pages[0].click("#" + id);
      clicks.push({ id, atMs: Math.round(performance.now() - start) });
    }
    const [a, b] = await Promise.all(
      pages.map((page) =>
        page.evaluate(() => {
          const v = document.querySelector("video");
          return {
            time: v.currentTime,
            rate: v.playbackRate,
            paused: v.paused,
            seeking: v.seeking,
            readyState: v.readyState,
          };
        }),
      ),
    );
    samples.push({
      atMs: Math.round(performance.now() - start),
      a,
      b,
      driftMs: Math.round((a.time - b.time) * 1000),
    });
    await sleep(200);
  }
  const trace = relay.finish();
  const elapsed = performance.now() - start;
  const [a, b] = await Promise.all(
    pages.map((page) => page.evaluate(() => window.observations)),
  );
  const frames = trace.filter(
    (m) => m.position !== undefined && m.atMs < duration,
  );
  if (
    !["a-down", "b-down"].every((side) => frames.some((m) => m.link === side))
  )
    throw Error("Missing playback traffic on a receiver");
  const injected = frames.filter(
    (m) => m.link.startsWith(link) && m.delayMs >= 300,
  );
  if (!["normal", "controls"].includes(scenario) && !injected.length)
    throw Error("No delayed playback frames on " + link);
  for (const side of ["a", "b"]) {
    if (samples.at(-1)[side].time - samples[0][side].time < elapsed / 3000)
      throw Error("Playback stalled on " + side);
  }
  const summary = {
    a: countEvents(a, elapsed),
    b: countEvents(b, elapsed),
    drift: summarizeLatencies(samples.map((s) => Math.abs(s.driftMs))),
    recoveryMs: recoveryTime(samples, duration),
    delayedFrames: injected.length,
    peakDelayMs: Math.max(...frames.map((m) => m.delayMs)),
  };
  if (scenario === "controls") {
    summary.controlLatencyMs = {};
    for (const [i, event] of [
      "pause",
      "playing",
      "seeking",
      "ratechange",
    ].entries()) {
      const near = (e) =>
        e.type === event &&
        e.atMs >= clicks[i].atMs - 100 &&
        e.atMs < (clicks[i + 1]?.atMs ?? duration);
      const source = a.find(near);
      const peer = b.find(
        (e) =>
          near(e) &&
          (event !== "seeking" || Math.abs(e.time - source?.time) < 0.5) &&
          (event !== "ratechange" || e.rate === 1.5),
      );
      if (!source || !peer) throw Error("Control did not propagate: " + event);
      summary.controlLatencyMs[event] = peer.atMs - source.atMs;
    }
  }
  return { summary, samples, events: { a, b }, clicks, trace };
}
