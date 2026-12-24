import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { catalog } from "../src/catalog.js";
import { Attempt } from "../src/evidence.js";
import {
  partialTraceability,
  verifyRun,
  type Result,
} from "../src/suite-coverage.js";
import { traceMarkdown } from "../src/trace-markdown.js";

const rule = catalog.find(
  (op) => op.operationKey === "reaper.failed-first-announcement.retry-converge",
)!;

async function run(): Promise<Result> {
  const scope = {
    scenarioId: "reaper",
    domain: "resilience" as const,
    runId: randomUUID(),
    attemptId: randomUUID(),
  };
  const attempt = new Attempt(scope);
  for (let i = 0; i < 2; i++) {
    const action = attempt.begin(rule.operationKey);
    for (const key of rule.requiredAssertionKeys)
      await action.check(key, () => true);
  }
  return {
    ...scope,
    browser: "153.0",
    pages: ["popup", "video"],
    operations: verifyRun(scope, attempt, { operations: 1, groups: 2 }),
  };
}

test("requirement and scenario links retain every execution and distinguish controls", async () => {
  const item = await run();
  const control = {
    ...item,
    runId: randomUUID(),
    attemptId: randomUUID(),
    scenarioId: "memory-restart",
    operations: [],
  };
  const trace = partialTraceability([item, control]);
  const req = trace.requirements.find(
    (r) => r.requirementId === rule.requirementId,
  )!;
  assert.ok(req.operationKeys.includes(rule.operationKey));
  assert.ok(!req.missingOperationKeys.includes(rule.operationKey));
  assert.deepEqual(req.scenarioIds, ["reaper"]);
  assert.deepEqual(
    trace.requirements.find((r) => r.requirementId === "REQ-F033")
      ?.controlScenarioIds,
    ["memory-restart"],
  );
  assert.deepEqual(trace.scenarios[0].requirementIds, [rule.requirementId]);
  const md = traceMarkdown(trace, randomUUID(), "commit", {
    "admin-auth": "assertion",
  });
  for (const id of [rule.requirementId, "reaper", "memory-restart"]) {
    assert.ok(md.includes("### " + id + "\n"));
    assert.ok(md.includes("[" + id + "](#" + id.toLowerCase() + ")"));
  }
  for (const op of item.operations)
    assert.equal(md.split(op.operationExecutionId).length, 3);
  for (const key of rule.requiredAssertionKeys)
    assert.ok(md.includes("`" + key + "` → `" + rule.assertions[key] + "`"));
  for (const field of [
    item.runId,
    item.attemptId,
    rule.assertionPolicy,
    "browser-e2e",
    "chromium 153.0",
    "packages/e2e",
    "`popup`",
    "`video`",
    "Control only",
    "No coverage credit",
    "`admin-auth` · `assertion`",
  ])
    assert.ok(md.includes(field), field);
});

test("a missing execution has no scenario link even if the requirement has a control", () => {
  const trace = partialTraceability([]);
  assert.deepEqual(
    trace.requirements.flatMap((r) => r.operationKeys).sort(),
    catalog.map((op) => op.operationKey).sort(),
  );
  for (const req of trace.requirements) {
    assert.deepEqual(req.scenarioIds, []);
    assert.deepEqual(req.operationKeys, req.missingOperationKeys);
  }
  assert.match(
    traceMarkdown(trace, randomUUID(), "commit"),
    /No verified group/,
  );
});

test("rejects missing or malformed browser page tags before rendering", async () => {
  const item = await run();
  for (const pages of [[], [""], ["popup](https://example.com)"]])
    assert.throws(() => partialTraceability([{ ...item, pages }]), /page tags/);
});
