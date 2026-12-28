import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

const repository = "sky1wu/Bili-SyncPlay";
type Job = {
  name: string;
  run_id: number;
  run_attempt: number;
  status: string;
  conclusion: string;
  started_at: string;
  completed_at: string;
  steps: { name: string; conclusion: string }[];
};
type Artifact = { name: string; size_in_bytes: number };
type Classification = "product" | "harness" | "external" | "harness-flake";
type Status =
  | Classification
  | "passed"
  | "needs-triage"
  | "docs"
  | "runner"
  | "approval"
  | "control"
  | "cancelled";
type Row = {
  id: number;
  status: Status;
  seconds?: number;
  bytes?: number;
  slowSmoke?: boolean;
};

export function classify(
  id: number,
  jobs: Job[],
  artifacts: Artifact[],
  triage?: unknown,
): Row {
  assert.ok(Number.isSafeInteger(id) && id > 0);
  const candidates = jobs.filter(
    (j) => j.run_id === id && j.run_attempt === 1 && j.name === "browser-e2e",
  );
  const job = candidates[0];
  if (
    candidates.length !== 1 ||
    job.status !== "completed" ||
    !Array.isArray(job.steps)
  )
    return { id, status: "runner" };
  const seconds =
    (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0)
    return { id, status: "runner" };
  const matrix = job.steps.find((s) => s.name === "Smoke then full matrix");
  const upload = artifacts.filter((a) => a.name === "browser-e2e-1");
  const bytes =
    upload.length === 1 &&
    Number.isSafeInteger(upload[0].size_in_bytes) &&
    upload[0].size_in_bytes > 0
      ? upload[0].size_in_bytes
      : undefined;
  const row = {
    id,
    seconds,
    bytes,
    slowSmoke: job.steps.some(
      (s) => s.name === "Smoke over 300 s" && s.conclusion === "success",
    ),
  };
  if (job.conclusion === "success") {
    if (
      matrix?.conclusion === "skipped" &&
      job.steps.some(
        (s) =>
          s.name === "Classify changed paths" && s.conclusion === "success",
      ) &&
      !upload.length
    )
      return { ...row, status: "docs" };
    return {
      ...row,
      status: matrix?.conclusion === "success" && bytes ? "passed" : "harness",
    };
  }
  if (triage !== undefined) {
    assert.ok(
      triage === "product" ||
        triage === "harness" ||
        triage === "external" ||
        triage === "harness-flake" ||
        triage === "control",
      "Invalid reviewed diagnosis",
    );
    return { ...row, status: triage };
  }
  if (matrix?.conclusion === "failure" || matrix?.conclusion === "cancelled")
    return { ...row, status: "needs-triage" };
  return {
    ...row,
    status: job.conclusion === "cancelled" ? "cancelled" : "harness",
  };
}

export function weekly(rows: Row[]) {
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
  const actual = rows.filter(
    (r) => !["docs", "approval", "control", "cancelled"].includes(r.status),
  );
  const seconds = actual
    .flatMap((r) => (r.seconds ? [r.seconds] : []))
    .sort((a, b) => a - b);
  const count = (s: Status) => actual.filter((r) => r.status === s).length;
  const tasks = actual
    .filter(
      (r) => r.status !== "passed" || r.slowSmoke || (r.seconds ?? 0) > 600,
    )
    .map((r) => ({
      id: "E2E-704-" + r.id,
      url:
        "https://github.com/" +
        repository +
        "/actions/runs/" +
        r.id +
        "/attempts/1",
      status: r.status,
      overBudget: (r.seconds ?? 0) > 600,
      slowSmoke: r.slowSmoke === true,
    }));
  const available = actual.length - count("runner");
  return {
    runs: actual.length,
    docs: rows.filter((r) => r.status === "docs").length,
    approval: rows.filter((r) => r.status === "approval").length,
    controls: rows.filter((r) => r.status === "control").length,
    cancelled: rows.filter((r) => r.status === "cancelled").length,
    passed: count("passed"),
    harness: count("harness"),
    flake: count("harness-flake"),
    product: count("product"),
    external: count("external"),
    unclassified: count("needs-triage"),
    runnerUnavailable: count("runner"),
    runnerAvailable: available,
    p95Seconds: seconds[Math.ceil(seconds.length * 0.95) - 1] ?? null,
    maxSeconds: seconds.at(-1) ?? null,
    slowSmoke: tasks.filter((t) => t.slowSmoke).length,
    overBudget: tasks.filter((t) => t.overBudget).length,
    artifactBytes: actual.reduce((sum, r) => sum + (r.bytes ?? 0), 0),
    tasks,
    rows,
  };
}

function request(path: string): string {
  for (let i = 0; ; i++) {
    try {
      return execFileSync(
        "gh",
        [
          "api",
          "--paginate",
          "--slurp",
          "repos/" + repository + "/actions/" + path,
        ],
        {
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch {
      if (i === 2) throw Error("Cannot read Actions metrics");
    }
  }
}
function api<T>(read: typeof request, path: string, field: string): T[] {
  const pages = JSON.parse(read(path));
  assert.ok(Array.isArray(pages) && pages.length > 0);
  const list = pages.flatMap((p) => {
    assert.ok(Array.isArray(p[field]));
    return p[field];
  });
  assert.equal(list.length, pages[0].total_count, "Incomplete API sample");
  return list;
}

const day = 86400000;
export function windowDays(now: number) {
  const end = Math.floor(now / day) * day;
  const date = (t: number) => new Date(t).toISOString().slice(0, 10);
  return date(end - 7 * day) + ".." + date(end - day);
}
export function collect(
  now: number,
  read = request,
  triage: Record<string, unknown> = JSON.parse(
    readFileSync(new URL("./browser-triage.json", import.meta.url), "utf8"),
  ),
) {
  const window = windowDays(now);
  const runs = api<{
    id: number;
    event: string;
    conclusion: string;
    run_attempt: number;
  }>(
    read,
    "workflows/browser-e2e.yml/runs?per_page=100&created=" + window,
    "workflow_runs",
  ).filter((r) => r.event === "pull_request" || r.event === "push");
  const rows = runs.map(({ id, event, conclusion, run_attempt }): Row => {
    assert.ok(Number.isSafeInteger(id) && id > 0);
    const base = "runs/" + id;
    const first = base + "/attempts/1";
    const jobs = api<Job>(read, first + "/jobs?per_page=100", "jobs");
    const expired = triage[id] === "approval-expired";
    if (!jobs.length) {
      // The workflow list describes the latest attempt, including after approval.
      if (run_attempt !== 1) {
        const pages = JSON.parse(read(first));
        assert.ok(Array.isArray(pages) && pages.length === 1);
        const attempt = pages[0];
        assert.equal(attempt.id, id);
        assert.equal(attempt.run_attempt, 1);
        assert.equal(attempt.status, "completed");
        conclusion = attempt.conclusion;
      }
      if (
        conclusion === "action_required" ||
        (expired && event === "pull_request" && conclusion === "failure")
      )
        return { id, status: "approval" };
      if (conclusion === "cancelled") return { id, status: "cancelled" };
      return { id, status: "runner" };
    }
    return classify(
      id,
      jobs,
      api<Artifact>(read, base + "/artifacts?per_page=100", "artifacts"),
      expired ? undefined : triage[id],
    );
  });
  return { window, ...weekly(rows) };
}

if (import.meta.main) {
  const report = collect(Date.now());
  const { tasks, ...stats } = report;
  const path = process.env.RUNNER_TEMP ?? ".tmp";
  writeFileSync(
    join(path, "browser-week.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  const body =
    [
      "## Browser E2E · " + report.window,
      "",
      ...Object.entries(stats)
        .filter(([key]) => key !== "rows" && key !== "window")
        .map(([key, value]) => "- " + key + " = " + (value ?? "n/a")),
      "",
      "First attempts only. Windows and site outcomes are tracked on the private controller.",
      ...tasks.map(
        (t) =>
          "- [ ] [" +
          t.id +
          "](" +
          t.url +
          ") " +
          t.status +
          (t.overBudget ? " · over 600 s" : "") +
          (t.slowSmoke ? " · smoke over 300 s" : ""),
      ),
    ].join("\n") + "\n";
  console.log(body);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
  if (tasks.length) {
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, "alerts=true\n");
    writeFileSync(join(path, "browser-tasks.md"), body);
  }
}
