import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { CLOCK_SYNC_INTERVAL_MS } from "../../extension/src/background/clock-sync.ts";
import { summarizeLatencies } from "../lib/stats.ts";
import { sampler } from "./media.mjs";
import { until } from "./runtime.mjs";

export const duration = 2 * CLOCK_SYNC_INTERVAL_MS;
export const offset = 5000;
export function driftingClock(read = () => performance.now()) {
  let start = Infinity;
  return {
    begin(t) {
      start = t;
    },
    now() {
      const t = read();
      const fraction = Math.min(1, Math.max(0, (t - start) / duration));
      return Math.floor(performance.timeOrigin + t + offset * (1 - fraction));
    },
  };
}

export async function clockProbe(clock, a, b, url, inspect) {
  const get = await Promise.all([sampler(a.page), sampler(b.page)]);
  await a.page.click("#toggle");
  await until(async () => !(await get[1]()).paused, "clock probe playing");
  const popup = await b.popup(url);
  const sample = async () => {
    const value = await popup.read(
      `document.querySelector('#debug-logs').textContent.match(/Clock sync offset=(-?\\d+)ms .*?out=(-?\\d+)ms in=(-?\\d+)ms/)?.slice(1,4).map(Number)`,
    );
    if (!value) return null;
    const [published, outbound, inbound] = value;
    return { published, raw: (outbound + inbound) / 2 };
  };
  const initial = await until(async () => {
    const value = await sample();
    return (
      value &&
      Math.abs(value.raw - offset) < 100 &&
      Math.abs(value.published - offset) < 100 &&
      value
    );
  }, "fixed offset calibration");
  const start = performance.now();
  clock.begin(start);
  const drifts = [],
    versions = new Set();
  let lag = 0,
    last = -Infinity;
  while (performance.now() - start < duration + 2500) {
    const [left, right] = await Promise.all(get.map((fn) => fn()));
    const { room } = await inspect();
    const current = await sample();
    if (current && current.published - current.raw > 450) {
      lag = Math.max(lag, current.published - current.raw);
      assert.ok(!left.paused && !right.paused);
      drifts.push(Math.round(Math.abs(left.at - right.at) * 1000));
      assert.ok(room.playback.serverTime >= last);
      last = room.playback.serverTime;
      versions.add(last);
    }
    await wait(300);
  }
  await popup.close();
  assert.ok(
    versions.size >= 2,
    "insufficient updates during observed clock lag",
  );
  const result = {
    initial,
    lag,
    updates: versions.size,
    drift: summarizeLatencies(drifts),
  };

  assert.ok(
    result.drift.p95Ms <= 450,
    "sustained drift under clock skew: " + result.drift.p95Ms + "ms",
  );
  return result;
}
