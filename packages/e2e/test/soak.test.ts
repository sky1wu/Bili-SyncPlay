import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { Attempt } from "../src/evidence.js";
import { catalog } from "../src/catalog.js";
import { verifyRun, partialTraceability } from "../src/suite-coverage.js";
import { replay } from "../src/soak-evidence.js";
import { parseUsage } from "../src/soak-metrics.js";
import {
  plan,
  readRound,
  findJob,
  type Job,
  type Round,
} from "../src/soak-round.js";
import { summarize, markdown } from "../src/soak-summary.js";

const batch = {
  repository: "example/test",
  runId: "123",
  commit: "sha",
  rounds: [1, 2],
  root: "",
};
const job: Job = {
  name: "trial (1) / soak-round-1",
  id: 345,
  run_id: 123,
  run_attempt: 1,
  labels: ["ubuntu-24.04"],
  status: "completed",
  conclusion: "success",
  started_at: "2026-01-01T00:00:00Z",
  completed_at: "2026-01-01T00:09:16Z",
  steps: [],
};

test("only two pilot jobs or the full set of 100 are valid", () => {
  assert.deepEqual(plan("[1,2]"), [1, 2]);
  assert.equal(
    plan(JSON.stringify(Array.from({ length: 100 }, (_, i) => i + 1))).length,
    100,
  );
  for (const input of ["[]", "[1]", "[1,1]", "[1,3]", "[2,1]", "null"])
    assert.throws(() => plan(input));
});
test("the full job duration includes startup and cleanup, and retries cannot replace the first job", () => {
  const first = { ...job, conclusion: "failure" };
  const retry = { ...job, run_attempt: 2, id: 567 };
  const selected = findJob(batch, [first, retry], 1);
  assert.equal(selected?.job.conclusion, "failure");
  assert.equal(selected?.seconds, 556);
  for (const jobs of [
    [retry],
    [job, job],
    [{ ...job, labels: ["self-hosted"] }],
    [{ ...job, run_id: 444 }],
    [{ ...job, completed_at: "" }],
  ])
    assert.equal(findJob(batch, jobs, 1), undefined);
});
test("parses resource samples even after a nonzero exit, without including process output", () => {
  const metrics = parseUsage(
    "Command exited with non-zero status 1\nMatrix elapsed 34.5 s, CPU user 16.3 s, system 2.4 s, peak process RSS 778899 KiB\n",
  );
  assert.equal(metrics.userSeconds, 16.3);
  assert.equal(metrics.peakRssKiB, 778899);
  assert.throws(() => parseUsage("unavailable"));
});
test("reaper must use the external service and prove both receipt and idle convergence", async () => {
  const scope = {
    scenarioId: "reaper",
    attemptId: randomUUID(),
    runId: randomUUID(),
  };
  const attempt = new Attempt(scope);
  const rule = catalog.find(
    (r) => r.operationKey === "reaper.failed-first-announcement.retry-converge",
  )!;
  const op = attempt.begin(rule.operationKey);
  for (const key of rule.requiredAssertionKeys) await op.check(key, () => true);
  const receipt = { ...scope, domain: "resilience" as const };
  const counts = { operations: 1, groups: 1 };
  const operations = verifyRun(receipt, attempt, counts);
  const row = partialTraceability([
    {
      ...receipt,
      browser: "153",
      redis: "external",
      pages: ["popup", "video"],
      operations,
    },
  ]).scenarios[0];
  assert.equal(replay(row, counts).operations.length, 1);
  assert.throws(() => replay({ ...row, redis: "managed" }, counts));
  for (const category of ["peer-result", "stability-window"]) {
    const missing = structuredClone(row);
    missing.operations[0].assertions = missing.operations[0].assertions.filter(
      (a) => a.category !== category,
    );
    assert.throws(() => replay(missing, counts));
  }
  const duplicate = structuredClone(row);
  duplicate.operations.push(duplicate.operations[0]);
  assert.throws(() => replay(duplicate, counts));
});
test("missing reports, residual keys, failed jobs and wrong commits stay in the denominator", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "browser-soak-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "rounds", "browser-soak-1-1");
  await mkdir(dir, { recursive: true });
  const read = (entry = job) => readRound({ ...batch, root }, [entry], 1);
  assert.equal((await read()).status, "harness");
  const info = {
    round: 1,
    attempt: 1,
    runId: "123",
    commit: "sha",
    suiteId: randomUUID(),
    redisClean: true,
    verifiedBytes: 321,
    peakRssKiB: 100,
    matrixSeconds: 480,
    userSeconds: 100,
    systemSeconds: 3,
  };
  for (const override of [
    { redisClean: false },
    { commit: "wrong" },
    { attempt: 2 },
    { round: 2 },
    { userSeconds: undefined },
    {},
  ]) {
    await writeFile(
      join(dir, "round.json"),
      JSON.stringify({ ...info, ...override }),
    );
    assert.equal((await read()).status, "harness");
  }
  await writeFile(
    join(dir, "traceability.json"),
    JSON.stringify({
      ...info,
      complete: false,
      failedScenarios: { reaper: "timeout" },
    }),
  );
  const failure = await read({
    ...job,
    conclusion: "failure",
    steps: [{ name: "Smoke then full matrix", conclusion: "failure" }],
  });
  assert.equal(failure.status, "needs-triage");
  assert.deepEqual(failure.failures, [
    { domain: "resilience", scenario: "reaper", kind: "timeout" },
  ]);
  const result = summarize(batch, [
    failure,
    await readRound({ ...batch, root }, [job], 2),
  ]);
  assert.equal(result.planned, 2);
  assert.equal(result.passed, 0);
  assert.equal(result.unresolved, 1);
  assert.equal(result.harness, 1);
  assert.equal(result.withinBudget, false);
  assert.match(markdown(result), /reaper/);
});
test("a green pilot is never a stability sign-off and duplicate jobs count as failures", () => {
  const rows: Round[] = [1, 2].map((round) => ({
    jobId: round + 10,
    round,
    seconds: 500 + round,
    status: "pass",
  }));
  const pilot = summarize(batch, rows);
  assert.equal(pilot.passed, 2);
  assert.equal(pilot.cleanHundred, false);
  assert.match(markdown(pilot), /Pilot only/);
  assert.equal(pilot.jobSeconds?.p95, 502);
  assert.equal(
    summarize(batch, [rows[0], { ...rows[1], jobId: 11 }]).harness,
    1,
  );
  assert.throws(() => summarize(batch, rows.slice(1)));
  assert.equal(
    summarize(batch, [
      rows[0],
      { ...rows[1], seconds: 601, status: "over-budget" },
    ]).withinBudget,
    false,
  );
});

test("the full plan evaluates the infrastructure threshold independently from budget and sign-off", () => {
  const rounds = plan(
    JSON.stringify(Array.from({ length: 100 }, (_, i) => i + 1)),
  );
  const run = { ...batch, rounds };
  const rows: Round[] = rounds.map((round) => ({
    round,
    jobId: round,
    seconds: 594,
    status: "pass",
  }));
  assert.equal(summarize(run, rows).cleanHundred, true);
  rows[0].status = "needs-triage";
  assert.equal(summarize(run, rows).harnessLimit, "pending-triage");
  rows[0].status = "harness";
  assert.equal(summarize(run, rows).harnessLimit, "within-limit");
  assert.equal(summarize(run, rows).cleanHundred, false);
  rows[1].status = "harness";
  assert.equal(summarize(run, rows).harnessLimit, "exceeded");
});
