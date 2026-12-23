import { markSuite } from "./suite-files.js";
import { appendFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { createRun, workspace } from "./run.js";
import { runDomain, schedule } from "./coordinator.js";
import {
  checkContract,
  traceability,
  partialTraceability,
  verifyDomain,
  type Receipt,
  type Result,
} from "./suite-coverage.js";
import { collectRun, writeReport, type Upload } from "./suite-report.js";
import type { Domain } from "./suites.js";

parseArgs({ options: {} });
const started = performance.now();
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: workspace,
  encoding: "utf8",
}).trim();
const suite = await createRun();
await suite.close();
const root = suite.artifacts;
const summary: string[] = [
  "## Browser E2E",
  "",
  "Commit `" + commit + "`",
  "Suite `" + suite.id + "`",
];
const files: Upload[] = [];
const results: Result[] = [];
const issues: string[] = [];
const failedScenarios: Record<string, string> = {};
let bytes = 0;
console.log("Browser E2E suite", root);

async function output(name: string, value: string) {
  if (process.env.GITHUB_OUTPUT)
    await appendFile(process.env.GITHUB_OUTPUT, name + "=" + value + "\n");
}
await markSuite(suite.id);
await output("suite_id", suite.id);
async function run(domain: Domain) {
  const start = performance.now();
  const receipts: Receipt[] = [];
  const rows: Result[] = [];
  let failed = false;
  try {
    await runDomain(suite.id, domain, receipts);
  } catch {
    issues.push(domain + " worker failed");
    failed = true;
  }
  for (const receipt of receipts) {
    if (receipt.rejection) {
      const { kind, step, browser } = receipt.rejection;
      failedScenarios[receipt.scenarioId] = kind;
      issues.push(
        receipt.scenarioId +
          " (" +
          kind +
          ") rejected at " +
          step +
          " (Chromium " +
          browser +
          ")",
      );
      failed = true;
      continue;
    }
    try {
      const report = await collectRun(root, suite.id, commit, receipt);
      files.push(...report.approved);
      bytes += report.bytes;
      if (!report.result) failedScenarios[receipt.scenarioId] = report.kind;
      if (report.result) rows.push(report.result);
      else
        issues.push(
          receipt.scenarioId +
            " (" +
            report.kind +
            ") failed at " +
            report.failure +
            " (Chromium " +
            report.browser +
            ")" +
            (report.incomplete
              ? " — incomplete smoke diagnostics, details withheld"
              : ""),
        );
    } catch {
      failedScenarios[receipt.scenarioId] = "invalid-evidence";
      issues.push(
        receipt.scenarioId +
          " rejected: missing or invalid diagnostic, execution or coverage evidence",
      );
      failed = true;
    }
  }
  results.push(...rows);
  summary.push(
    "- " +
      domain +
      " — " +
      rows.length +
      " passed in " +
      Math.round((performance.now() - start) / 1000) +
      " s",
  );
  if (failed || rows.length !== receipts.length) throw Error("Domain failed");
  verifyDomain(domain, rows);
}
let phase = "catalog";
try {
  checkContract();
  phase = "external Redis configuration";
  if (
    process.env.BROWSER_REQUIRE_EXTERNAL_REDIS === "1" &&
    !process.env.REDIS_URL?.trim()
  )
    throw Error("CI requires Redis");
  phase = "browser scenarios";
  await schedule(run);
  phase = "coverage";
  const report = traceability(results);
  files.push(
    await writeReport(
      root,
      "traceability.json",
      JSON.stringify({ suiteId: suite.id, commit, ...report }),
    ),
  );
  summary.push(
    "",
    "Verified " +
      report.totals.operations +
      " operations across " +
      results.length +
      " scenarios (" +
      report.totals.P0 +
      " P0, " +
      report.totals.P1 +
      " P1).",
  );
} catch {
  issues.push("Browser E2E failed during " + phase);
  process.exitCode = 1;
  // Keep earlier verified groups available even if a later worker failed.
  try {
    const partial = partialTraceability(results);
    files.push(
      await writeReport(
        root,
        "traceability.json",
        JSON.stringify({
          suiteId: suite.id,
          commit,
          ...partial,
          failedScenarios,
        }),
      ),
    );
  } catch {
    issues.push("Partial traceability rejected");
  }
} finally {
  const elapsed = Math.round(performance.now() - started);
  const browsers = [...new Set(results.map((r) => r.browser))];
  summary.push(
    "",
    ...issues,
    "Chromium " + (browsers.join(", ") || "unavailable"),
    "Elapsed " + elapsed + " ms. Scenario artifacts " + bytes + " bytes.",
  );
  const text = summary.join("\n") + "\n";
  console.log(text);
  files.push(await writeReport(root, "summary.md", text));
  const manifest = await writeReport(
    root,
    "manifest.json",
    JSON.stringify({ suiteId: suite.id, commit, files }),
  );
  await output("manifest_hash", manifest.hash);
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
}
