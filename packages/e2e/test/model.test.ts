import assert from "node:assert/strict";
import test from "node:test";
import { choices, createModel, modelLimit, modelPlan } from "../src/model.js";
import { catalog } from "../src/catalog.js";
import type { operations } from "../src/operations.js";

const run: ReturnType<typeof operations>["operation"] = async (_, act) =>
  act(async () => {});
test("bounded playback journeys replay and end with a paused leave", () => {
  assert.notDeepEqual(modelPlan(701, 18), modelPlan(42, 18));
  for (let limit = 9; limit <= modelLimit; limit++) {
    for (const seed of [1, 2, 11, 42, 701, 912, 0xffffffff]) {
      const plan = modelPlan(seed, limit);
      assert.deepEqual(plan, modelPlan(seed, limit));
      assert.ok(plan.length <= limit);
      assert.deepEqual(
        plan.slice(0, 5).map((s) => s.key),
        [
          "room.create",
          "room.copy-invite",
          "room.join-button",
          "page.video.share",
          "playback.user.play",
        ],
      );
      for (const [i, s] of plan.entries()) {
        if (i) assert.deepEqual(s.before, plan[i - 1].after);
        if (s.key === "playback.user.play")
          assert.equal(s.before.playback, "paused");
        else if (s.key.startsWith("playback."))
          assert.equal(s.before.playback, "playing");
        if (s.key === "playback.user.set-rate") assert.equal(s.before.rate, 1);
        assert.ok(choices(s.before).includes(s.key));
      }
      const last = plan.at(-1)!;
      assert.equal(last.key, "room.leave");
      assert.equal(last.before.playback, "paused");
      assert.equal(last.before.rate, 1.5);
      assert.ok(last.after.seeks >= 1 && last.after.seeks <= 3);
      assert.deepEqual(choices(last.after), []);
    }
  }
});
test("reject out of range seeds and budgets", () => {
  for (const n of [0, -1, 1.1, NaN, Infinity, 0x100000000])
    assert.throws(() => modelPlan(n, 9));
  for (const n of [8, 9.5, 19, NaN]) assert.throws(() => modelPlan(1, n));
});
test("an illegal action, missing observation or expired budget cannot earn an edge", async () => {
  for (const mode of ["diverge", "omit", "late", "false"]) {
    let now = 0;
    const model = createModel(701, 18, () => now);
    const operation = model.observe(run);
    await assert.rejects(
      operation(
        mode === "diverge" ? "room.leave" : "room.create",
        async (check) => {
          await check("initiator-visible", mode !== "false");
          if (mode !== "omit") await check("server-result", true);
          if (mode === "late") now = 90000;
        },
      ),
    );
    assert.throws(() => model.finish());
    assert.deepEqual(model.report.edges, {});
    assert.deepEqual(
      model.failure().prefix,
      mode === "diverge" ? [] : ["room.create"],
    );
  }
});
test("keep repeated transitions and only the attempted prefix on failure", async () => {
  const model = createModel(701, 18);
  const operation = model.observe(run);
  for (const { key } of model.report.plan.slice(0, -1))
    await operation(key, async (check) => {
      for (const k of catalog.find((c) => c.operationKey === key)!
        .requiredAssertionKeys)
        await check(k.slice(key.length + 1), true);
    });
  assert.ok(Object.values(model.report.edges).some((count) => count > 1));
  assert.deepEqual(
    model.failure().prefix,
    model.report.plan.slice(0, -1).map((s) => s.key),
  );
  assert.match(model.failure().replay, /--seed 701 --steps 18$/);
  assert.throws(() => model.finish());
});
