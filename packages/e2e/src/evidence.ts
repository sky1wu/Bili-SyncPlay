import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { catalog, type Category, type Operation } from "./catalog.js";

type Scope = { runId: string; scenarioId: string; attemptId: string };
export type Execution = Scope & {
  operationExecutionId: string;
  operationKey: string;
};
export type Evidence = Execution & {
  requirementId: string;
  evidenceId: string;
  assertionKey: string;
  category: Category;
  passed: boolean;
  at: number;
};

export class Attempt {
  readonly executions: Execution[] = [];
  readonly evidence: Evidence[] = [];
  constructor(readonly scope: Scope) {}
  begin(operationKey: string) {
    const operation = catalog.find((o) => o.operationKey === operationKey);
    if (!operation) throw Error("Unknown operation " + operationKey);
    const execution = {
      ...this.scope,
      operationKey,
      operationExecutionId: randomUUID(),
    };
    this.executions.push(execution);
    return {
      id: execution.operationExecutionId,
      check: async (
        assertionKey: string,
        assertion: () => boolean | Promise<boolean>,
      ) => {
        const category = operation.assertions[assertionKey];
        if (!category || !Object.hasOwn(operation.assertions, assertionKey))
          throw Error("Unknown assertion " + assertionKey);
        let passed = false;
        try {
          passed = (await assertion()) === true;
          if (!passed) assert.fail("Failed assertion " + assertionKey);
        } finally {
          this.evidence.push({
            ...execution,
            requirementId: operation.requirementId,
            evidenceId: randomUUID(),
            assertionKey,
            category,
            passed,
            at: performance.now(),
          });
        }
      },
    };
  }
}

function keyOf(row: Execution) {
  return JSON.stringify([
    row.runId,
    row.scenarioId,
    row.attemptId,
    row.operationExecutionId,
  ]);
}

export function coverage(
  runId: string,
  executions: Execution[],
  evidence: Evidence[],
  required: Operation[] = catalog,
) {
  if (!runId || !required.length || !executions.length)
    throw Error("Empty coverage input");
  const groups = new Map<string, { operation: Operation; seen: Set<string> }>();
  const ids = new Set<string>();
  const wanted = new Map(required.map((r) => [r.operationKey, r]));
  if (wanted.size !== required.length) throw Error("Duplicate operation");
  for (const operation of required) {
    const source = catalog.find(
      (c) => c.operationKey === operation.operationKey,
    );
    if (!source || JSON.stringify(source) !== JSON.stringify(operation))
      throw Error("Catalog mismatch: " + operation.operationKey);
  }
  for (const row of executions) {
    const key = keyOf(row);
    const operation = wanted.get(row.operationKey);
    if (
      !operation ||
      row.runId !== runId ||
      !row.scenarioId ||
      !row.attemptId ||
      !row.operationExecutionId ||
      groups.has(key)
    )
      throw Error("Invalid execution " + row.operationKey);
    groups.set(key, { operation, seen: new Set() });
  }
  const errors: string[] = [];
  for (const e of evidence) {
    const group = groups.get(keyOf(e));
    const id = JSON.stringify([e.scenarioId, e.attemptId, e.evidenceId]);
    if (
      !group ||
      !e.evidenceId ||
      !Number.isFinite(e.at) ||
      ids.has(id) ||
      e.operationKey !== group.operation.operationKey ||
      e.requirementId !== group.operation.requirementId ||
      !Object.hasOwn(group.operation.assertions, e.assertionKey) ||
      group.operation.assertions[e.assertionKey] !== e.category ||
      group.seen.has(e.assertionKey)
    )
      throw Error("Invalid evidence " + e.assertionKey);
    ids.add(id);
    if (e.passed !== true) errors.push("Failed: " + e.assertionKey);
    else group.seen.add(e.assertionKey);
  }
  const covered = new Set<string>();
  for (const [id, { operation, seen }] of groups) {
    const missing = operation.requiredAssertionKeys.filter((k) => !seen.has(k));
    if (missing.length) errors.push(id + " missing " + missing.join(", "));
    else covered.add(operation.operationKey);
  }
  for (const key of wanted.keys())
    if (!covered.has(key)) errors.push("Uncovered: " + key);
  if (errors.length) throw Error(errors.join("\n"));
  return { operations: covered.size, groups: groups.size };
}
