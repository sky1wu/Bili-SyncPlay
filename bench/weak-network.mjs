import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { parseArgs } from "node:util";

import { listenSingleNode } from "./lib/room-bench.ts";
import { getDefaultSecurityConfig } from "../server/src/app.ts";
import { MULTI_NODE_ALLOWED_ORIGIN } from "../server/test/multi-node-test-kit.ts";
import {
  buildExtension,
  makeClip,
  openPlayer,
  connectPair,
} from "./lib/playback-browser.mjs";
import { createSteppedClock, scenarios, startRelay } from "./lib/weak-link.mjs";
import { measure } from "./lib/playback-measurement.mjs";

const { values } = parseArgs({
  options: {
    scenario: { type: "string", default: "all" },
    link: { type: "string", default: "b" },
    "duration-seconds": { type: "string", default: "15" },
    "recovery-seconds": { type: "string", default: "8" },
    "clock-step-ms": { type: "string" },
    "clock-step-at": { type: "string", default: "start" },
    baseline: { type: "string" },
    output: { type: "string", default: ".tmp/weak-network/results.json" },
  },
});
const duration = Number(values["duration-seconds"]) * 1000;
const recovery = Number(values["recovery-seconds"]) * 1000;
const selected = values.scenario === "all" ? scenarios : [values.scenario];
const link = values.link;
const stepMs = Number(values["clock-step-ms"] ?? 0);
const phase = values["clock-step-at"];
if (
  !Number.isSafeInteger(stepMs) ||
  !["start", "middle", "recovery"].includes(phase)
) {
  throw Error(
    "Expected an integer --clock-step-ms and --clock-step-at start|middle|recovery",
  );
}
const stepAtMs =
  phase === "start" ? 0 : phase === "middle" ? duration / 2 : duration;
if (
  !selected.every((s) => scenarios.includes(s)) ||
  !/^[ab](-(up|down))?$/.test(link) ||
  !(
    duration >= 8000 &&
    duration <= 600000 &&
    recovery >= 3000 &&
    recovery <= 120000
  )
) {
  throw Error(
    "Expected --scenario all|" +
      scenarios.join("|") +
      ", --link a|b|a-up|a-down|b-up|b-down, duration 8–600s and recovery 3–120s",
  );
}
const baseline =
  values.baseline &&
  execFileSync(
    "git",
    [
      "rev-parse",
      "--verify",
      "--end-of-options",
      values.baseline + "^{commit}",
    ],
    { encoding: "utf8" },
  ).trim();
const output = resolve(values.output);
await mkdir(dirname(output), { recursive: true });
await mkdir(".tmp", { recursive: true });
const temp = await mkdtemp(resolve(".tmp/weak-network-"));
const report = {
  started: new Date().toISOString(),
  baseline,
  duration,
  recovery,
  link,
  clockStep:
    values["clock-step-ms"] === undefined ? undefined : { stepMs, stepAtMs },
  results: [],
};
let clip;
async function getClip(page) {
  clip ??= await readFile(
    await makeClip(page, temp, ((duration + recovery) / 1000) * 2 + 40),
    "base64",
  );
  return clip;
}

async function run(scenario, ref) {
  const variant = ref ? "baseline" : "current";
  console.log("Running", variant, scenario, link);
  const dir = await mkdtemp(temp + "/pair-");
  const clean = [];
  try {
    const clock = report.clockStep && createSteppedClock(stepMs, stepAtMs);
    const server = await listenSingleNode(
      {
        ...getDefaultSecurityConfig(),
        allowedOrigins: [MULTI_NODE_ALLOWED_ORIGIN],
      },
      clock?.now,
    );
    clean.push(server.cleanup);
    const relay = await startRelay(server.wsUrl, MULTI_NODE_ALLOWED_ORIGIN);
    clean.push(() => relay.close());
    const dist = await buildExtension(dir, ref, relay.url);
    const a = await openPlayer(
      dir + "/a",
      dist,
      relay.url + "/a",
      getClip,
      clean,
    );
    const b = await openPlayer(
      dir + "/b",
      dist,
      relay.url + "/b",
      getClip,
      clean,
    );
    await connectPair(a, b);
    const result = await measure([a, b], relay, {
      clock,
      scenario,
      link,
      duration,
      recovery,
    });
    const {
      a: left,
      b: right,
      drift,
      recoveryMs,
      peakDelayMs,
    } = result.summary;
    console.log({
      seeks: [left.seeks, right.seeks],
      rates: [left.rateChanges, right.rateChanges],
      p95Ms: drift.p95Ms,
      maxMs: drift.maxMs,
      recoveryMs,
      peakDelayMs,
    });
    return { variant, scenario, ...result };
  } finally {
    for (const close of clean.reverse()) await close();
    await rm(dir, { recursive: true, force: true });
  }
}
try {
  for (const scenario of selected)
    for (const ref of baseline ? [baseline, null] : [null]) {
      report.results.push(await run(scenario, ref));
      await writeFile(output, JSON.stringify(report, null, 2));
    }
  console.log(output);
} finally {
  await rm(temp, { recursive: true, force: true });
}
