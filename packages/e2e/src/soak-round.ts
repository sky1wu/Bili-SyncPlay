import { join } from "node:path";
import { requireRunId } from "./run.js";
import { readReportFile, verifyTrace } from "./soak-evidence.js";
import { domains, suites } from "./suites.js";

export type Job = {
  name: string;
  id: number;
  run_id: number;
  run_attempt: number;
  started_at: string;
  completed_at: string;
  status: string;
  conclusion: string;
  labels: string[];
  steps: { name: string; conclusion: string }[];
};
export interface Batch {
  runId: string;
  commit: string;
  rounds: number[];
  root: string;
}
export interface Round {
  round: number;
  jobId?: number;
  seconds?: number;
  status: "pass" | "harness" | "needs-triage" | "over-budget";
  reason?: string;
  metrics?: {
    suiteId: string;
    userSeconds: number;
    systemSeconds: number;
    matrixSeconds: number;
    peakRssKiB: number;
    verifiedBytes: number;
    redisClean: boolean;
  };
  evidence?: Awaited<ReturnType<typeof verifyTrace>>;
  failures?: { domain: string; scenario: string; kind: string }[];
}

export function plan(raw: string) {
  const rounds = JSON.parse(raw);
  if (
    !Array.isArray(rounds) ||
    ![2, 100].includes(rounds.length) ||
    rounds.some((n, i) => n !== i + 1)
  )
    throw Error("Invalid soak plan");
  return rounds as number[];
}

export function findJob(batch: Batch, jobs: Job[], round: number) {
  const found = jobs.filter(
    (job) =>
      job.name.split(" / ").at(-1) === "soak-round-" + round &&
      String(job.run_id) === batch.runId &&
      job.run_attempt === 1,
  );
  if (found.length !== 1) return;
  const job = found[0];
  const seconds =
    (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
  if (
    job.status !== "completed" ||
    !Number.isSafeInteger(job.id) ||
    !Number.isFinite(seconds) ||
    seconds <= 0 ||
    !job.labels.includes("ubuntu-24.04")
  )
    return;
  return { job, seconds };
}

export async function readRound(
  batch: Batch,
  jobs: Job[],
  round: number,
): Promise<Round> {
  const entry = findJob(batch, jobs, round);
  if (!entry)
    return {
      round,
      status: "harness",
      reason: "missing or ambiguous first-attempt job",
    };
  const { job, seconds } = entry;
  const row: Round = { round, jobId: job.id, seconds, status: "harness" };
  const dir = join(batch.root, "rounds", "browser-soak-1-" + round);
  let reason = "missing or invalid metrics";
  try {
    const m = (await readReportFile(dir, "round.json")) as Record<
      string,
      unknown
    >;
    if (
      m.round !== round ||
      m.commit !== batch.commit ||
      m.runId !== batch.runId ||
      m.attempt !== 1 ||
      typeof m.suiteId !== "string"
    )
      throw Error();
    const metric = (name: string, minimum = 0) => {
      const value = m[name];
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < minimum
      )
        throw Error();
      return value;
    };
    row.metrics = {
      suiteId: requireRunId(m.suiteId),
      userSeconds: metric("userSeconds"),
      systemSeconds: metric("systemSeconds"),
      matrixSeconds: metric("matrixSeconds", 1),
      peakRssKiB: metric("peakRssKiB", 1),
      verifiedBytes: metric("verifiedBytes", 1),
      redisClean: m.redisClean === true,
    };
    if (!row.metrics.redisClean)
      return { ...row, reason: "Redis cleanup not confirmed" };
    if (job.conclusion !== "success") {
      const step = job.steps.find((s) => s.conclusion === "failure");
      if (step?.name !== "Smoke then full matrix")
        return { ...row, reason: "job setup, upload or cleanup failed" };
      reason = "missing failure evidence";
      const partial = (await readReportFile(
        dir,
        "traceability.json",
      )) as Record<string, unknown>;
      if (
        partial.complete !== false ||
        partial.commit !== batch.commit ||
        partial.suiteId !== m.suiteId
      )
        throw Error();
      const known = partial.failedScenarios as Record<string, unknown>;
      const failures = [];
      for (const domain of domains) {
        for (const scenario of suites[domain]) {
          const kind = known[scenario.id];
          if (
            typeof kind === "string" &&
            [
              "scenario",
              "cleanup",
              "timeout",
              "scan",
              "artifact",
              "browser",
              "runtime-cleanup",
              "assertion",
              "invalid-evidence",
              "redis",
            ].includes(kind)
          )
            failures.push({ domain, scenario: scenario.id, kind });
        }
      }
      if (!failures.length) throw Error();
      return {
        ...row,
        status: "needs-triage",
        failures,
        reason: "inspect the first failure before assigning product or harness",
      };
    }
    reason = "missing or invalid execution evidence";
    row.evidence = await verifyTrace(dir, row.metrics.suiteId, batch.commit);
    if (seconds > 600)
      return { ...row, status: "over-budget", reason: "job exceeded 600 s" };
    return { ...row, status: "pass" };
  } catch {
    // Never publish raw API responses, assertion payloads or download errors.
    return { ...row, reason };
  }
}
