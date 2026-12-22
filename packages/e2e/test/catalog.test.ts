import test from "node:test";
import assert from "node:assert/strict";
import { catalog, fingerprint, parseCatalog } from "../src/catalog.js";
import { Attempt, coverage, type Evidence } from "../src/evidence.js";

test("the approved catalog expands to 94 P0 and 218 P1 operations with a policy each", () => {
  assert.equal(catalog.length, 312);
  assert.equal(catalog.filter((x) => x.priority === "P0").length, 94);
  assert.equal(
    fingerprint(catalog),
    "7b08c0e6559aa2b82be73689ddee42a4fbde5f3b32a3a7faa715e7a64cd9766d",
  );
  assert.ok(catalog.every((x) => x.requiredAssertionKeys.length > 0));
});
test("missing, repeated and unknown operation rules fail closed", () => {
  const docs = (p: string) =>
    "### 5.1 rules\n| P0 | label | REQ-F020 |\n" + p + "\n### 5.2 end";
  const row = "| REQ-F020 | x.{a,b}.{c,d} | peer-sync |";
  assert.equal(parseCatalog(docs(row)).length, 4);
  for (const bad of [
    row + "\n" + row,
    "",
    row.replace("x.", "*."),
    row.replace("peer-sync", "x"),
    row.replace("020", "019"),
  ])
    assert.throws(() => parseCatalog(docs(bad)));
});
const scope = { runId: "run", scenarioId: "fixture", attemptId: "one" };
async function complete(key: string, attemptId = "one") {
  const attempt = new Attempt({ ...scope, attemptId });
  const op = attempt.begin(key);
  const definition = catalog.find((x) => x.operationKey === key)!;
  for (const name of definition.requiredAssertionKeys)
    await op.check(name, () => true);
  return attempt;
}
test("removing each mandatory assertion individually invalidates the affected operation", async () => {
  for (const operation of catalog) {
    const { executions, evidence } = await complete(operation.operationKey);
    assert.equal(
      coverage("run", executions, evidence, [operation]).operations,
      1,
    );
    for (const row of evidence) {
      assert.throws(
        () =>
          coverage(
            "run",
            executions,
            evidence.filter((x) => x !== row),
            [operation],
          ),
        (e: Error) => e.message.includes(row.assertionKey),
      );
    }
  }
});
test("scenarios, retries and execution IDs cannot lend a missing assertion", async () => {
  const name = "playback.user.seek";
  const operation = catalog.find((r) => r.operationKey === name)!;
  const first = await complete(name);
  const second = await complete(name, "retry");
  const executions = first.executions.concat(second.executions);
  const all = first.evidence.concat(second.evidence);
  assert.equal(coverage("run", executions, all, [operation]).groups, 2);
  assert.throws(
    () =>
      coverage(
        "run",
        executions,
        first.evidence.slice(1).concat(second.evidence.slice(0, 1)),
        [operation],
      ),
    /missing/,
  );
  assert.throws(
    () =>
      coverage("run", executions.concat(first.executions), all, [operation]),
    /Invalid execution/,
  );
  for (const invalid of [
    { passed: false },
    { category: "server-result" },
    { evidenceId: all[1].evidenceId },
    { operationKey: "playback.user.*" },
    { scenarioId: "different" },
    { runId: "other" },
    { operationExecutionId: "" },
    { requirementId: "wrong" },
  ] satisfies Partial<Evidence>[]) {
    const rows = [{ ...all[0], ...invalid }, ...all.slice(1)];
    assert.throws(() => coverage("run", executions, rows, [operation]));
  }
  assert.throws(() =>
    coverage("run", executions, all, [
      { ...operation, assertionPolicy: "local-visible" },
    ]),
  );
  assert.throws(() => coverage("run", [], []));
});
test("a thrown assertion is recorded as failed", async () => {
  const a = new Attempt(scope);
  const op = a.begin("room.create");
  await assert.rejects(
    op.check("room.create/server-result", () => {
      throw Error("no server");
    }),
  );
  assert.equal(a.evidence[0].passed, false);
  assert.throws(() => a.begin("room.*"));
});
