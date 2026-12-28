import { converge, expectEventually } from "../src/playback.js";
import { Attempt } from "../src/evidence.js";
import { checkTraffic } from "../src/oracles.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { classify, collect, weekly, windowDays } from "../src/browser-week.js";
import { evaluate, type Batch } from "../src/browser-control.js";
import { batch } from "../src/windows-batch.js";
import { Blocked, RegressionError } from "../src/live-policy.js";

const commit = "a".repeat(40);
const now = Date.UTC(2026, 11, 25);
const digest = "b".repeat(64);
function fixture(at = now) {
  const id = randomUUID();
  const batch: Batch = {
    id,
    commit,
    started: at - 200,
    ended: at - 100,
    stable: {
      chrome: "passed",
      edge: "passed",
      firefox: "passed",
      chromeClock: "passed",
      edgeClock: "passed",
    },
    live: { video: "passed", festival: "passed", bangumi: "passed" },
  };
  return {
    request: { id, commit, login: false },
    receipt: { batch, preflight: true, cleanup: true, destroyed: true },
  };
}
test("batch runs five stable checks then serial pages and stops on login", async () => {
  const calls: string[] = [];
  const r = await batch(
    commit,
    randomUUID(),
    async (_, scenario) => {
      calls.push(scenario.id);
      if (scenario.id.endsWith("-festival"))
        return { error: new Blocked("login") };
    },
    async (ms) => {
      assert.equal(ms, 15000);
    },
  );
  assert.deepEqual(calls, [
    "windows-chrome-sync",
    "windows-edge-sync",
    "windows-firefox-sync",
    "windows-chrome-wsl-clock",
    "windows-edge-wsl-clock",
    "windows-chrome-live-site-video",
    "windows-chrome-live-site-festival",
  ]);
  assert.deepEqual(r.live, {
    video: "passed",
    festival: "external-blocked",
    bangumi: "not-run",
  });
});
test("product failure remains visible alongside an external block", async () => {
  const { request, receipt } = fixture();
  receipt.batch = await batch(
    commit,
    request.id,
    async (_, s) => {
      if (s.id.endsWith("-video"))
        return { error: new RegressionError("share") };
      if (s.id.endsWith("-festival")) return { error: new Blocked("risk") };
    },
    async () => {},
  );
  const result = evaluate(request, receipt, [], Date.now());
  assert.equal(result.decision, "stop");
  assert.ok(result.alerts.includes("live-product-failed"));
});
test("first external block is advisory, repeated or stale blocks alert", () => {
  const first = fixture();
  first.receipt.batch.live.festival = "external-blocked";
  const one = evaluate(first.request, first.receipt, [], now);
  assert.equal(one.decision, "advisory");
  const next = fixture(now + 1000);
  next.receipt.batch.live.video = "external-blocked";
  const two = evaluate(next.request, next.receipt, [one.row], now + 1000);
  assert.deepEqual(two.alerts, ["live-external-blocked"]);
  assert.equal(two.weekly.external, 2);
  const old = fixture(now - 86400001);
  const passed = evaluate(old.request, old.receipt, [], now - 86400001);
  assert.ok(
    evaluate(first.request, first.receipt, [passed.row], now).alerts.includes(
      "live-stale",
    ),
  );
});
test("release requires every stable and live lane, digest, isolation and configured login", () => {
  const f = fixture();
  const r = { ...f.request, releaseDigest: digest };
  const ok = { ...f.receipt, verifiedDigest: digest };
  assert.equal(evaluate(r, ok, [], now).decision, "passed");
  assert.equal(evaluate(r, ok, [], now).row.login, "unconfigured");
  assert.equal(
    evaluate({ ...r, login: true }, { ...ok, login: "passed" }, [], now)
      .decision,
    "passed",
  );
  for (const login of [
    undefined,
    "external-blocked",
    "product-failed",
    "infrastructure-error",
  ] as const)
    assert.equal(
      evaluate({ ...r, login: true }, { ...ok, login }, [], now).decision,
      "stop",
    );
  for (const partial of [
    { verifiedDigest: "wrong" },
    { preflight: false },
    { cleanup: false },
    { destroyed: false },
  ]) {
    assert.equal(evaluate(r, { ...ok, ...partial }, [], now).decision, "stop");
  }
  assert.deepEqual(evaluate(r, null, [], now).alerts, ["runner-offline"]);
  ok.batch.live.bangumi = "external-blocked";
  assert.equal(evaluate(r, ok, [], now).decision, "stop");
  ok.batch.live.bangumi = "passed";
  ok.batch.stable.edge = "product-failed";
  assert.deepEqual(evaluate(r, ok, [], now).alerts, ["stable-product-failed"]);
});
test("reject missing, mixed, stale and replayed evidence", () => {
  const { request, receipt } = fixture();
  const valid = evaluate(request, receipt, [], now);
  assert.throws(() => evaluate(request, receipt, [valid.row], now + 1));
  assert.throws(() => evaluate(request, receipt, [], now + 86400000));
  assert.throws(() =>
    evaluate({ ...request, id: randomUUID() }, receipt, [], now),
  );
  assert.throws(() =>
    evaluate({ ...request, commit: "c".repeat(40) }, receipt, [], now),
  );
  receipt.batch.live.festival = "not-run";
  assert.throws(() => evaluate(request, receipt, [], now));
  receipt.batch.live.festival = "passed";
  Reflect.deleteProperty(receipt.batch.stable, "firefox");
  assert.throws(() => evaluate(request, receipt, [], now));
});

const job = {
  name: "browser-e2e",
  run_id: 1,
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  started_at: new Date(now).toISOString(),
  completed_at: new Date(now + 600000).toISOString(),
  steps: [{ name: "Smoke then full matrix", conclusion: "success" }],
};
const artifact = { name: "browser-e2e-1", size_in_bytes: 120 };
test("weekly collection distinguishes approvals from missing jobs on the first attempt", () => {
  function sample(
    conclusion: string,
    {
      first,
      jobs = [],
      event = "pull_request",
      review,
    }: {
      first?: string;
      jobs?: (typeof job)[];
      event?: string;
      review?: string;
    } = {},
  ) {
    const run = { id: 1, event, run_attempt: first ? 2 : 1, conclusion };
    const responses = new Map<string, unknown>([
      [
        "workflows/browser-e2e.yml/runs?per_page=100&created=" +
          windowDays(now),
        { total_count: 1, workflow_runs: [run] },
      ],
      [
        "runs/1/attempts/1/jobs?per_page=100",
        { total_count: jobs.length, jobs },
      ],
      ["runs/1/artifacts?per_page=100", { total_count: 0, artifacts: [] }],
    ]);
    if (first)
      responses.set("runs/1/attempts/1", {
        id: 1,
        run_attempt: 1,
        status: "completed",
        conclusion: first,
      });
    return collect(now, (path) => JSON.stringify([responses.get(path)]), {
      1: review,
    });
  }
  assert.equal(sample("action_required").approval, 1);
  const approved = sample("success", { first: "action_required" });
  assert.equal(approved.approval, 1);
  assert.equal(approved.runnerUnavailable, 0);
  assert.equal(approved.tasks.length, 0);
  assert.equal(sample("cancelled").cancelled, 1);
  assert.equal(sample("success", { first: "cancelled" }).cancelled, 1);
  assert.equal(sample("failure").runnerUnavailable, 1);
  assert.equal(
    sample("action_required", { first: "failure" }).runnerUnavailable,
    1,
  );

  const review = "approval-expired";
  assert.equal(sample("failure", { review }).approval, 1);
  assert.equal(
    sample("failure", { event: "push", review }).runnerUnavailable,
    1,
  );
  assert.equal(sample("success", { review }).runnerUnavailable, 1);
  for (const first of ["failure", "cancelled"]) {
    const jobs = [
      {
        ...job,
        conclusion: first,
        steps: [{ ...job.steps[0], conclusion: first }],
      },
    ];
    const rerun = sample("success", { first, jobs, review });
    assert.equal(rerun.unclassified, 1);
    assert.equal(rerun.tasks.length, 1);
  }
});

test("weekly report counts first attempts once, preserves missing and unresolved evidence", () => {
  assert.equal(windowDays(now), "2026-12-18..2026-12-24");
  const first = classify(1, [job], [artifact]);
  assert.equal(first.status, "passed");
  const slow = classify(
    1,
    [
      {
        ...job,
        steps: [
          ...job.steps,
          { name: "Smoke over 300 s", conclusion: "success" },
        ],
      },
    ],
    [artifact],
  );
  assert.equal(weekly([slow]).tasks[0].slowSmoke, true);
  assert.equal(weekly([first]).tasks.length, 0);
  assert.equal(classify(1, [job], []).status, "harness");
  assert.equal(classify(1, [job, job], [artifact]).status, "runner");
  assert.equal(
    classify(1, [{ ...job, run_attempt: 2 }], [artifact]).status,
    "runner",
  );
  const failed = {
    ...job,
    conclusion: "failure",
    steps: [{ ...job.steps[0], conclusion: "failure" }],
  };
  assert.equal(
    classify(1, [failed, { ...job, run_attempt: 2 }], [artifact]).status,
    "needs-triage",
  );
  assert.throws(() => classify(1, [failed], [], "passed"));
  const docs = classify(
    1,
    [
      {
        ...job,
        steps: [
          { name: "Classify changed paths", conclusion: "success" },
          { ...job.steps[0], conclusion: "skipped" },
        ],
      },
    ],
    [],
  );
  assert.equal(docs.status, "docs");
  const events = weekly([
    first,
    { id: 2, status: "passed", seconds: 601 },
    { id: 3, status: "runner" },
    { id: 4, status: "docs" },
    { id: 5, status: "product" },
    { id: 6, status: "harness-flake" },
    { id: 7, status: "external" },
    { id: 8, status: "approval" },
    { id: 9, status: "control" },
  ]);
  assert.equal(events.runs, 6);
  assert.equal(events.flake, 1);
  assert.equal(events.runnerAvailable, 5);
  assert.equal(events.artifactBytes, 120);
  assert.equal(events.overBudget, 1);
  assert.equal(events.p95Seconds, 601);
  assert.equal(events.tasks.length, 5);
  assert.throws(() => weekly([first, first]));
});

test("real catalog and playback assertions produce failed product receipts", async () => {
  for (const fail of [
    async () =>
      new Attempt({
        runId: "run",
        attemptId: "attempt",
        scenarioId: "scenario",
      })
        .begin("room.create")
        .check("room.create/server-result", () => false),
    async () => checkTraffic([], []),
  ]) {
    const { request, receipt } = fixture();
    receipt.batch = await batch(
      commit,
      request.id,
      async (browser) => {
        if (browser === "edge") {
          try {
            await fail();
          } catch (error) {
            return { error };
          }
        }
      },
      async () => {},
    );
    assert.equal(receipt.batch.stable.edge, "product-failed");
    assert.equal(receipt.batch.live.bangumi, "passed");
    assert.deepEqual(evaluate(request, receipt, [], Date.now()).alerts, [
      "stable-product-failed",
    ]);
  }
});
test("failed setup and lost report stop further work but preserve the failed batch", async () => {
  for (const broken of ["driver", "archive"]) {
    const { request, receipt } = fixture();
    let count = 0;
    receipt.batch = await batch(
      commit,
      request.id,
      async () => {
        count++;
        if (count === 2) {
          if (broken === "driver") return { error: Error("browser closed") };
          throw Error("untrusted report");
        }
      },
      async () => {},
    );
    assert.equal(count, 2);
    assert.equal(receipt.batch.stable.edge, "infrastructure-error");
    assert.equal(receipt.batch.stable.firefox, "not-run");
    assert.equal(receipt.batch.live.video, "not-run");
    const result = evaluate(request, receipt, [], Date.now());
    assert.equal(result.decision, "stop");
    assert.ok(result.alerts.includes("stable-infrastructure-error"));
  }
});

test("broadcast and convergence failures remain assertions, driver faults do not", async () => {
  const url = "https://www.bilibili.com/video/BV1xx411c710";
  let at = 0;
  const read = async () => {
    at += 200;
    const player = {
      time: 0,
      paused: true,
      rate: 1,
      ready: 4,
      seeking: false,
      muted: true,
      at,
      url,
    };
    return { at, duration: 5, owner: player, member: { ...player } };
  };
  await assert.rejects(
    converge(
      read,
      { url, rate: 1, playing: false },
      [
        {
          direction: "out",
          side: "owner",
          at: performance.now(),
          seq: 1,
          actorId: "owner",
          playState: "paused",
          playbackRate: 1,
          currentTime: 0,
        },
      ],
      0,
      [],
      "pause",
    ),
    (e) =>
      e instanceof assert.AssertionError &&
      e.message.includes("Missing matching playback broadcast"),
  );
  await assert.rejects(
    expectEventually(() => false, "state", 1),
    assert.AssertionError,
  );
  await assert.rejects(
    expectEventually(() => new Promise<boolean>(() => {}), "lost driver", 5),
    (e) =>
      e instanceof Error &&
      !(e instanceof assert.AssertionError) &&
      e.message === "Timed out: lost driver",
  );
  const fault = Error("lost driver");
  await assert.rejects(
    expectEventually(async () => {
      throw fault;
    }, "state"),
    (e) => e === fault,
  );
});
