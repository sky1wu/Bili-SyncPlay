import { readFile, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { scan } from "./artifacts.js";
import { plan, readRound, type Job } from "./soak-round.js";
import { summarize, markdown } from "./soak-summary.js";

const {
  GITHUB_RUN_ATTEMPT,
  GITHUB_RUN_ID: runId,
  GITHUB_SHA: commit,
  GITHUB_REPOSITORY: repository,
  RUNNER_TEMP: root,
  PLANNED,
  GITHUB_STEP_SUMMARY,
} = process.env;
if (
  GITHUB_RUN_ATTEMPT !== "1" ||
  !runId ||
  !/^\d+$/.test(runId) ||
  !commit ||
  !repository ||
  !root ||
  !PLANNED ||
  !GITHUB_STEP_SUMMARY
)
  throw Error("Expected first-attempt GitHub job");
const batch = { runId, commit, repository, rounds: plan(PLANNED), root };
let jobs: Job[] = [];
try {
  const pages: { jobs: Job[] }[] = JSON.parse(
    await readFile(join(root, "jobs.json"), "utf8"),
  );
  jobs = pages.flatMap((p) => p.jobs);
} catch {
  // Report every planned round as missing if the API step failed.
  process.exitCode = 1;
}
const rows = [];
for (const round of batch.rounds)
  rows.push(await readRound(batch, jobs, round));
const report = summarize(batch, rows);
const text = markdown(report);
const json = JSON.stringify(report, null, 2);
for (const [name, body] of [
  ["soak.json", json],
  ["soak.md", text],
]) {
  scan(name, Buffer.from(body), []);
  await writeFile(join(root, name), body, { flag: "wx" });
}
await appendFile(GITHUB_STEP_SUMMARY, text);
console.log(text);
if (report.passed !== report.planned) process.exitCode = 1;
