import assert from "node:assert/strict";
import type { Batch, Round } from "./soak-round.js";

function distribution(values: number[]) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  return {
    samples: sorted.length,
    min: sorted[0],
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: sorted[sorted.length - 1],
  };
}
export function summarize(
  batch: Batch & { repository: string },
  rows: Round[],
) {
  assert.deepEqual(
    rows.map((r) => r.round),
    batch.rounds,
  );
  const url =
    "https://github.com/" + batch.repository + "/actions/runs/" + batch.runId;
  const suites = new Set<string>(),
    jobs = new Set<number>();
  const rounds = rows.map((r) => {
    const jobUrl = r.jobId ? url + "/job/" + r.jobId : undefined;
    if (
      (r.jobId && jobs.has(r.jobId)) ||
      (r.metrics && suites.has(r.metrics.suiteId))
    ) {
      return {
        ...r,
        jobUrl,
        status: "harness" as const,
        reason: "duplicate job or suite",
      };
    }
    if (r.jobId) jobs.add(r.jobId);
    if (r.metrics) suites.add(r.metrics.suiteId);
    return { ...r, jobUrl };
  });
  const passed = rounds.filter((r) => r.status === "pass").length;
  const harness = rounds.filter((r) => r.status === "harness").length;
  const unresolved = rounds.filter((r) => r.status === "needs-triage").length;
  const withinBudget = rounds.every(
    (r) => r.seconds !== undefined && r.seconds <= 600,
  );
  const planned = rounds.length;
  return {
    runId: batch.runId,
    commit: batch.commit,
    url,
    attempt: 1,
    pilot: planned !== 100,
    planned,
    passed,
    harness,
    unresolved,
    withinBudget,
    harnessLimit:
      planned !== 100
        ? "pilot"
        : harness > 1
          ? "exceeded"
          : unresolved
            ? "pending-triage"
            : "within-limit",
    // Leave failures open until the first failure has a reviewed diagnosis.
    cleanHundred: planned === 100 && passed === 100 && withinBudget,
    jobSeconds: distribution(
      rounds.flatMap((r) => (r.seconds === undefined ? [] : [r.seconds])),
    ),
    rounds,
  };
}

export function markdown(report: ReturnType<typeof summarize>) {
  const d = report.jobSeconds;
  const lines = [
    "# Browser E2E " + (report.pilot ? "pilot" : "stability run"),
    "",
    "[Run " +
      report.runId +
      "](" +
      report.url +
      ") · attempt 1 · `" +
      report.commit +
      "`",
    "",
    report.passed +
      "/" +
      report.planned +
      " passed · " +
      report.harness +
      " infrastructure failures · " +
      report.unresolved +
      " awaiting diagnosis.",
    "Harness limit (at most 1 failure per 100) — " + report.harnessLimit + ".",
    report.pilot
      ? "Pilot only. This batch cannot qualify for branch protection."
      : report.cleanHundred
        ? "All 100 checks passed within budget. Maintainer review is still required."
        : "Do not promote. Review every failure and the 600 s budget.",
    d
      ? "Full job seconds (min / p50 / p95 / max) — " +
        [d.min, d.p50, d.p95, d.max].join(" / ") +
        " (" +
        d.samples +
        " samples)."
      : "No job timings available.",
    "",
    "| Round | First job | Outcome | Job s | CPU s | Peak RSS KiB | Verified bytes | Keys | Redis clean | Details |",
    "| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |",
  ];
  for (const row of report.rounds) {
    const m = row.metrics;
    const details = [
      row.reason,
      ...(row.failures ?? []).map((f) =>
        [f.domain, f.scenario, f.kind].join("/"),
      ),
    ]
      .filter(Boolean)
      .join(" · ");
    lines.push(
      "| " +
        [
          row.round,
          row.jobUrl ? "[" + row.jobId + "](" + row.jobUrl + ")" : "missing",
          row.status,
          row.seconds ?? "-",
          m ? (m.userSeconds + m.systemSeconds).toFixed(2) : "-",
          m?.peakRssKiB ?? "-",
          m?.verifiedBytes ?? "-",
          row.evidence?.totals.operations ?? "-",
          m?.redisClean ?? "unknown",
          details,
        ].join(" | ") +
        " |",
    );
  }
  return lines.join("\n") + "\n";
}
