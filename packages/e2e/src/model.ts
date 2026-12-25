import assert from "node:assert/strict";
import type { operations } from "./operations.js";
import { catalog } from "./catalog.js";

export const modelLimit = 18;
const budget = 90000;
type State = {
  room: "idle" | "created" | "invited" | "joined" | "left";
  playback: "absent" | "playing" | "paused";
  rate: number;
  seeks: number;
};
type Step = { key: string; before: State; after: State };
const play = "playback.user.play",
  pause = "playback.user.pause",
  seek = "playback.user.seek",
  rate = "playback.user.set-rate";

// The member leaves only once both players have paused. A 180 s clip covers
// 90 s at 1.5x plus at most three 5 s jumps. Never generate a no-op control.
export function choices(s: State): string[] {
  switch (s.room) {
    case "idle":
      return ["room.create"];
    case "created":
      return ["room.copy-invite"];
    case "invited":
      return ["room.join-button"];
    case "left":
      return [];
  }
  if (s.playback === "absent") return ["page.video.share"];
  if (s.playback === "paused") return [play, "room.leave"];
  return [
    pause,
    ...(s.seeks < 3 ? [seek] : []),
    ...(s.rate === 1 ? [rate] : []),
  ];
}

function advance(s: State, key: string): State {
  assert.ok(choices(s).includes(key), "Illegal model operation");
  switch (key) {
    case "room.create":
      return { ...s, room: "created" };
    case "room.copy-invite":
      return { ...s, room: "invited" };
    case "room.join-button":
      return { ...s, room: "joined" };
    case "page.video.share":
    case pause:
      return { ...s, playback: "paused" };
    case play:
      return { ...s, playback: "playing" };
    case rate:
      return { ...s, rate: 1.5 };
    case seek:
      return { ...s, seeks: s.seeks + 1 };
    case "room.leave":
      return { ...s, room: "left" };
    default:
      throw Error("Unknown model operation");
  }
}

export function modelPlan(seed: number, limit: number) {
  assert.ok(
    Number.isSafeInteger(seed) && seed > 0 && seed <= 0xffffffff,
    "Invalid seed",
  );
  assert.ok(
    Number.isInteger(limit) && limit >= 9 && limit <= modelLimit,
    "Invalid step limit",
  );
  const steps: Step[] = [];
  let state: State = { room: "idle", playback: "absent", rate: 1, seeks: 0 };
  let x = seed;
  function append(key: string) {
    const after = advance(state, key);
    steps.push({ key, before: state, after });
    state = after;
  }
  // Reserve the last two slots for pause/leave. Always exercise at least
  // one seek and one rate change, even at the minimum length.
  while (steps.length < limit - 2) {
    const available = choices(state).filter((k) => k !== "room.leave");
    const missing = [
      ...(state.rate === 1 ? [rate] : []),
      ...(state.seeks === 0 ? [seek] : []),
    ];
    const remaining = limit - 2 - steps.length;
    const allowed = available.filter(
      (k) => k !== pause || remaining >= 2 + missing.length,
    );
    const options = allowed.filter(
      (k) => k !== seek || state.seeks === 0 || remaining > missing.length,
    );
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    if (!options.length) break;
    append(options[(x >>> 0) % options.length]);
  }
  if (state.playback === "playing") append(pause);
  append("room.leave");
  assert.ok(state.rate === 1.5 && state.seeks >= 1 && steps.length <= limit);
  return steps;
}

type Operation = ReturnType<typeof operations>["operation"];
type Observation = {
  key: string;
  checks: Record<string, boolean>;
  passed: boolean;
};
export function createModel(
  seed: number,
  limit: number,
  now = () => performance.now(),
) {
  const plan = modelPlan(seed, limit);
  const started = now();
  const observations: Observation[] = [];
  const edges: Record<string, number> = {};
  const report = { seed, limit, budgetMs: budget, plan, observations, edges };
  function inBudget() {
    assert.ok(now() - started < budget, "Model budget exhausted");
  }
  function observe(operation: Operation): Operation {
    return async (key, act) => {
      const step = plan[observations.length];
      assert.equal(step?.key, key, "Execution diverged from seed");
      const observed: Observation = { key, checks: {}, passed: false };
      inBudget();
      observations.push(observed);
      const result = await operation(key, async (check) => {
        const value = await act(async (name, ok) => {
          observed.checks[name] = ok;
          await check(name, ok);
        });
        const rule = catalog.find((r) => r.operationKey === key)!;
        for (const k of rule.requiredAssertionKeys)
          assert.equal(
            observed.checks[k.slice(key.length + 1)],
            true,
            "Missing model postcondition",
          );
        inBudget();
        return value;
      });
      observed.passed = true;
      const edge = [
        step.before.room,
        step.before.playback,
        step.before.rate,
        key,
        step.after.room,
        step.after.playback,
        step.after.rate,
      ].join("/");
      edges[edge] = (edges[edge] ?? 0) + 1;
      return result;
    };
  }
  const buttons = new Map<string, "Play" | "Pause" | "Seek" | "Rate">([
    [play, "Play"],
    [pause, "Pause"],
    [seek, "Seek"],
    [rate, "Rate"],
  ] as const);
  const controls = plan
    .filter((s) => buttons.has(s.key))
    .map(({ key, before, after }) => ({
      before,
      name: key.slice("playback.user.".length),
      button: buttons.get(key)!,
      playing: after.playback === "playing",
      rate: after.rate,
    }));
  function finish() {
    assert.equal(observations.length, plan.length);
    assert.ok(observations.every((o) => o.passed));
    inBudget();
    return [...new Set(plan.map((s) => s.key))];
  }
  function failure() {
    return {
      replay:
        "npm run test:e2e:browser:model -- --seed " +
        seed +
        " --steps " +
        limit,
      prefix: observations.map((o) => o.key),
    };
  }
  return { observe, controls, report, finish, failure };
}
export type JourneyModel = ReturnType<typeof createModel>;
