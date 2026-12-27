import assert from "node:assert/strict";
import { catalog } from "./catalog.js";
import { coverage, type Execution, type Evidence } from "./evidence.js";
import {
  verifyAdminScope,
  verifyPageScope,
  verifyResilienceScope,
} from "./operations.js";
import { smokeRequirements } from "./smoke.js";
import { domains, suites, type Domain } from "./suites.js";
import { requireRunId } from "./run.js";
import type { Rejection } from "./runner.js";
import { digest } from "./artifacts.js";

// Pin the entire contract, including mandatory assertions and categories.
// Removing an assertion from both the driver and the catalog must be visible.
export function checkContract() {
  assert.equal(
    digest(Buffer.from(JSON.stringify(catalog))),
    "c5a4ac7aa2df12daf6c6ad98cf6b8704ccfeb71f60eb62b403642a876d647889",
    "Review the browser operation contract",
  );
  const ids = domains.flatMap((domain) => suites[domain].map((s) => s.id));
  assert.equal(ids.length, new Set(ids).size);
  assert.equal(ids.length, 55);
  for (const id of [
    "journey",
    "late-join",
    "restart",
    "resync",
    "reaper",
    "memory-restart",
    "weak-periodic",
    "rejoin-full",
  ])
    assert.ok(ids.includes(id), "Missing mandatory scenario: " + id);
}

export interface Receipt {
  domain: Domain;
  scenarioId: string;
  attemptId: string;
  runId: string;
  files?: Record<string, string>;
  rejection?: Rejection;
}
interface Records {
  executions: Execution[];
  evidence: Evidence[];
}

export function verifyRun(
  receipt: Receipt,
  records: Records,
  summary: unknown,
) {
  const { scenarioId, attemptId, runId } = receipt;
  const { executions, evidence } = records;
  if (scenarioId === "memory-restart") {
    assert.equal(executions.length, 0);
    assert.equal(evidence.length, 0);
    return [];
  }
  for (const row of executions) {
    assert.ok(
      row.scenarioId === scenarioId &&
        row.attemptId === attemptId &&
        row.runId === runId,
      "Mixed scenario or attempt",
    );
    requireRunId(row.operationExecutionId);
  }
  const keys = new Set(executions.map((x) => x.operationKey));
  const required =
    receipt.domain === "smoke"
      ? smokeRequirements(scenarioId === "late-join")
      : catalog.filter((o) => keys.has(o.operationKey));
  const verified = coverage(runId, executions, evidence, required);
  assert.deepEqual(
    verified,
    summary,
    "Scenario coverage changed after execution",
  );
  return executions.map(({ operationKey, operationExecutionId }) => ({
    operationKey,
    operationExecutionId,
    assertions: evidence
      .filter((row) => row.operationExecutionId === operationExecutionId)
      .map(({ assertionKey, category, at, evidenceId }) => ({
        assertionKey,
        category,
        at,
        evidenceId: requireRunId(evidenceId),
        passed: true,
      })),
  }));
}

export function verifyDomain(domain: Domain, results: Result[]) {
  const rows = results.filter((r) => r.domain === domain);
  assert.deepEqual(
    rows.map((r) => r.scenarioId).sort(),
    suites[domain].map((s) => s.id).sort(),
    "Missing or repeated scenario: " + domain,
  );
  const keys = rows.flatMap((r) => r.operations.map((o) => o.operationKey));
  if (domain === "pages") verifyPageScope(keys);
  if (domain === "resilience") verifyResilienceScope(keys);
  if (domain === "admin") verifyAdminScope(keys);
}

export type Result = Omit<Receipt, "files" | "rejection"> & {
  browser: string;
  pages: string[];
  redis?: string;
  operations: ReturnType<typeof verifyRun>;
};

// Partial reports never grant coverage. Keep verified groups for diagnosis even
// when a later scenario fails and the CI workspace is removed.
function report(results: Result[], complete: boolean) {
  const byKey = new Map<
    string,
    Array<{
      scenarioId: string;
      runId: string;
      attemptId: string;
      operationExecutionId: string;
    }>
  >();
  const seen = new Set<string>();
  const runs = new Set<string>();
  for (const result of results) {
    const { runId, attemptId, scenarioId } = result;
    assert.ok(!runs.has(requireRunId(runId)), "Duplicate run");
    runs.add(runId);
    requireRunId(attemptId);
    assert.ok(/^[a-z0-9-]+$/.test(scenarioId), "Invalid scenario tag");
    assert.ok(
      Array.isArray(result.pages) &&
        result.pages.length &&
        result.pages.every(
          (tag) => typeof tag === "string" && /^[a-z0-9-]+$/.test(tag),
        ),
      "Invalid observed page tags",
    );
    if (complete)
      assert.match(
        result.browser,
        /^\d+(?:\.\d+)*$/,
        "Missing browser version",
      );
    for (const { operationKey, operationExecutionId } of result.operations) {
      requireRunId(operationExecutionId);
      assert.ok(!seen.has(operationExecutionId), "Reused execution ID");
      seen.add(operationExecutionId);
      const list = byKey.get(operationKey) ?? [];
      list.push({ scenarioId, runId, attemptId, operationExecutionId });
      byKey.set(operationKey, list);
    }
  }
  if (complete) {
    checkContract();
    for (const domain of domains) verifyDomain(domain, results);
    assert.deepEqual(
      [...byKey.keys()].sort(),
      catalog.map((r) => r.operationKey).sort(),
      "Incomplete browser coverage",
    );
  }
  const controls = results
    .filter((r) => r.scenarioId === "memory-restart")
    .map((r) => ({
      scenarioId: r.scenarioId,
      runId: r.runId,
      attemptId: r.attemptId,
      requirementId: "REQ-F033",
      outcome: "passed",
    }));
  const operations = catalog.map((rule) => ({
    ...rule,
    groups: byKey.get(rule.operationKey) ?? [],
  }));
  const byOperation = new Map(operations.map((op) => [op.operationKey, op]));
  const scenarios = results.map((r) => ({
    ...r,
    automationLayer: "browser-e2e",
    engine: "chromium",
    outcome: "passed",
    owner: "packages/e2e",
    requirementIds: [
      ...new Set([
        ...r.operations.map(
          (op) => byOperation.get(op.operationKey)!.requirementId,
        ),
        ...controls
          .filter((c) => c.runId === r.runId)
          .map((c) => c.requirementId),
      ]),
    ],
  }));
  // Keep the full catalog in partial reports. Only verified execution groups
  // can link a requirement to a covering scenario, never the memory control.
  const requirements = [...new Set(operations.map((op) => op.requirementId))]
    .sort()
    .map((requirementId) => {
      const rules = operations.filter(
        (op) => op.requirementId === requirementId,
      );
      return {
        requirementId,
        operationKeys: rules.map((op) => op.operationKey),
        missingOperationKeys: rules
          .filter((op) => !op.groups.length)
          .map((op) => op.operationKey),
        scenarioIds: [
          ...new Set(rules.flatMap((op) => op.groups.map((g) => g.scenarioId))),
        ].sort(),
        controlScenarioIds: controls
          .filter((c) => c.requirementId === requirementId)
          .map((c) => c.scenarioId),
      };
    });
  return {
    complete,
    controls,
    requirements,
    scenarios,
    operations,
    totals: {
      scenarios: results.length,
      groups: seen.size,
      operations: byKey.size,
      P0: catalog.filter(
        (o) => byKey.has(o.operationKey) && o.priority === "P0",
      ).length,
      P1: catalog.filter(
        (o) => byKey.has(o.operationKey) && o.priority === "P1",
      ).length,
    },
  };
}

export function traceability(results: Result[]) {
  return report(results, true);
}
export function partialTraceability(results: Result[]) {
  return report(results, false);
}
