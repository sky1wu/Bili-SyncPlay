import assert from "node:assert/strict";
import { catalog } from "./catalog.js";
import { Attempt, coverage } from "./evidence.js";
import type { Diagnostics } from "./artifacts.js";
import type { Run } from "./run.js";

export function verifyPageScope(executed: Iterable<string>) {
  return verifyScope(executed, /^REQ-F0(1[0-8]|20|2[4-8])$/, "page");
}

export function verifyResilienceScope(executed: Iterable<string>) {
  return verifyScope(executed, /^REQ-F0(2[1239]|3[1-7])$/, "resilience");
}

export function verifyAdminScope(executed: Iterable<string>) {
  return verifyScope(executed, /^REQ-F04[0-5]$/, "admin");
}

function verifyScope(executed: Iterable<string>, ids: RegExp, label: string) {
  const required = catalog
    .filter((o) => ids.test(o.requirementId))
    .map((o) => o.operationKey);
  const keys = new Set(executed);
  assert.deepEqual(
    [...keys].sort(),
    required.sort(),
    "missing or unexpected " + label + " operations",
  );
  return keys.size;
}

export function operations(
  run: Run,
  output: Diagnostics,
  metadata: Record<string, unknown>,
  scenarioId: string,
) {
  const attempt = new Attempt({
    runId: run.id,
    attemptId: String(metadata.attemptId),
    scenarioId,
  });
  async function operation<T>(
    key: string,
    act: (check: (name: string, ok: boolean) => Promise<void>) => Promise<T>,
  ) {
    const op = attempt.begin(key);
    const previous = metadata.operationExecutionId;
    metadata.operationExecutionId = op.id;
    const result = await output.step(
      key,
      () => act((name, ok) => op.check(key + "/" + name, () => ok)),
      op.id,
    );
    metadata.operationExecutionId = previous;
    return result;
  }
  function finish(required: string[]) {
    const rules = required.map((key) => {
      const op = catalog.find((c) => c.operationKey === key);
      assert.ok(op, "Missing requirement: " + key);
      return op;
    });
    metadata.coverage = coverage(
      run.id,
      attempt.executions,
      attempt.evidence,
      rules,
    );
  }
  const save = () =>
    output.json("evidence", {
      executions: attempt.executions,
      evidence: attempt.evidence,
    });
  return { operation, finish, save };
}
