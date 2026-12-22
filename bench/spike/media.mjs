import assert from "node:assert/strict";
import { summarizeLatencies } from "../lib/stats.ts";
import { until } from "./runtime.mjs";

export async function sampler(page) {
  const cdp = await page.context().newCDPSession(page);
  const evaluate = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      userGesture: false,
    });
    assert.ok(!result.exceptionDetails, "player observation failed");
    return result.result.value;
  };
  return () =>
    evaluate(
      "({at:v.currentTime,rate:v.playbackRate,paused:v.paused,ready:v.readyState,seeking:v.seeking,events,ended:v.ended,activated:navigator.userActivation.hasBeenActive})",
    );
}

// Observe only the genuine isolated-world play() promise in the unmuted
// control. Return a rejecting chain so the production catch still runs.
export async function rejectionProbe(b) {
  const session = await b.context.newCDPSession(b.page);
  let isolated;
  session.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.origin === b.origin) isolated = context.id;
  });
  await session.send("Runtime.enable");
  assert.ok(isolated, "missing extension world");
  let rejection;
  session.on("Runtime.consoleAPICalled", ({ args }) => {
    if (args[0]?.value === "m0:play-error") rejection = args[1].value;
  });
  const result = await session.send("Runtime.evaluate", {
    contextId: isolated,
    userGesture: false,
    expression: `(()=>{
 const original=HTMLMediaElement.prototype.play;
 HTMLMediaElement.prototype.play=function(){
   return original.call(this).catch(error=>{console.debug("m0:play-error",error.name);throw error});
 };
 })()`,
  });
  assert.ok(!result.exceptionDetails);
  return () => rejection;
}

export function closeEnough(a, b, playing, rate) {
  return (
    [a, b].every(
      (v) =>
        !v.seeking && v.ready >= 3 && v.paused === !playing && v.rate === rate,
    ) && Math.abs(a.at - b.at) <= (playing ? 0.45 : 0.15)
  );
}

export async function measure(a, b, audible, url) {
  const read = await Promise.all([sampler(a.page), sampler(b.page)]);
  const snapshot = () => Promise.all(read.map((get) => get()));
  const initial = await snapshot();
  assert.ok(
    initial.every((p) => !p.activated && !p.events.includes("play")),
    "pre-activated player",
  );
  if (audible) {
    const rejected = await rejectionProbe(b);
    await a.page.click("#toggle");
    assert.equal(
      await until(rejected, "unmuted play rejection"),
      "NotAllowedError",
    );
    const p = await b.popup(url);
    await p.check(
      "document.querySelector('#debug-logs').textContent.includes('Skipped delayed play()')",
      "production rejection diagnostic",
    );
    await p.close();
    assert.ok((await read[1]()).paused);
    return { rejection: "NotAllowedError" };
  }
  const timings = {},
    drift = [];
  async function action(button, label, playing, rate) {
    const before = await read[1]();
    const start = performance.now();
    await a.page.click("#" + button);
    let first, previous;
    await until(async () => {
      const [x, y] = await snapshot();
      if (
        !closeEnough(x, y, playing, rate) ||
        (button === "seek" && y.at < before.at + 4) ||
        (playing && previous !== undefined && y.at <= previous)
      ) {
        first = undefined;
      } else {
        if (first === undefined) {
          first = performance.now();
          timings[label] = Math.round(first - start);
        }
        drift.push(Math.round(Math.abs(x.at - y.at) * 1000));
        if (performance.now() - first >= 600) return true;
      }
      previous = y.at;
    }, label + " convergence");
  }
  await action("toggle", "play", true, 1);
  await action("toggle", "pause", false, 1);
  await action("toggle", "resume", true, 1);
  await action("seek", "seek", true, 1);
  await action("rate", "rate", true, 1.5);
  await a.page.click("#end");
  await until(
    async () => (await snapshot()).every((v) => v.events.includes("ended")),
    "natural end",
  );
  const { events } = await read[1]();
  for (const event of [
    "play",
    "pause",
    "seeking",
    "ratechange",
    "canplay",
    "waiting",
    "ended",
  ])
    assert.ok(events.includes(event), "missing peer event " + event);
  return {
    timings,
    drift: summarizeLatencies(drift),
    peerEvents: Object.fromEntries(
      [...new Set(events)].map((e) => [
        e,
        events.filter((t) => t === e).length,
      ]),
    ),
  };
}
