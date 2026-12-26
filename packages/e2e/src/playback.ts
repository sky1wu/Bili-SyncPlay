import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { until } from "../../../bench/spike/runtime.mjs";
import {
  checkTraffic,
  stableWindow,
  timing,
  type Frame,
  type Expected,
  type Pair,
  type Player,
} from "./oracles.js";

async function readPlayer(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  return async (): Promise<Player> => {
    // Runtime.evaluate without a user gesture cannot prime autoplay.
    const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
      expression: `(()=>{const v=document.querySelector('video'); return {time:v.currentTime,paused:v.paused,rate:v.playbackRate,ready:v.readyState,seeking:v.seeking,muted:v.muted,at:performance.now(),url:location.href}})()`,
      userGesture: false,
      returnByValue: true,
    });
    if (exceptionDetails) throw Error("Could not sample video");
    return result.value;
  };
}
export async function players(owner: Page, member: Page) {
  const [left, right] = await Promise.all([
    readPlayer(owner),
    readPlayer(member),
  ]);
  return pairSampler(left, right);
}

export function pairSampler(
  left: () => Promise<Player>,
  right: () => Promise<Player>,
) {
  return async (): Promise<Pair> => {
    const start = performance.now();
    const [a, b] = await Promise.all([left(), right()]);
    const duration = performance.now() - start;
    return { at: start + duration / 2, duration, owner: a, member: b };
  };
}

// A failed product predicate and a failed browser read are distinct.
export async function expectEventually<T>(
  read: () => Promise<T> | T,
  label: string,
  timeout?: number,
) {
  // bounded() can time out with the same label while the driver is
  // still reading. Only a completed, negative observation earns a verdict.
  let observed = false;
  try {
    return await until(
      async () => {
        observed = false;
        const value = await read();
        observed = true;
        return value;
      },
      label,
      timeout,
    );
  } catch (error) {
    if (
      observed &&
      error instanceof Error &&
      error.message === "Timed out: " + label
    )
      assert.fail(error.message);
    throw error;
  }
}

export async function converge(
  read: () => Promise<Pair>,
  expected: Expected,
  frames: Frame[],
  start: number,
  samples: Pair[],
  label: string,
) {
  const steady = stableWindow(expected);
  const index = samples.length;
  await expectEventually(
    async () => {
      const p = await read();
      samples.push(p);
      return steady(p);
    },
    label + " convergence",
    expected.minimum === undefined ? timing.timeout : timing.seekTimeout,
  );
  const ended = performance.now();
  const action = frames.filter((f) => f.at >= start && f.at <= ended);
  const stats = checkTraffic(action, samples.slice(index), !expected.late);
  if (
    !expected.late &&
    !action.some(
      (f) =>
        f.side === "member" &&
        f.direction === "in" &&
        action.some(
          (o) =>
            o.side === "owner" &&
            o.direction === "out" &&
            o.seq === f.seq &&
            o.actorId === f.actorId,
        ) &&
        f.playState === (expected.playing ? "playing" : "paused") &&
        f.playbackRate === expected.rate,
    )
  )
    assert.fail("Missing matching playback broadcast: " + label);
  return stats;
}
