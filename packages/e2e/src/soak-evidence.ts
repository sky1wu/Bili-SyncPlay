import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { traceMarkdown } from "./trace-markdown.js";
import { scan } from "./artifacts.js";
import { requireRunId } from "./run.js";
import { catalog } from "./catalog.js";
import { domains } from "./suites.js";
import { traceability, verifyRun, type Result } from "./suite-coverage.js";
import type { Evidence, Execution } from "./evidence.js";

const requirements = new Map(
  catalog.map((r) => [r.operationKey, r.requirementId]),
);
type Trace = ReturnType<typeof traceability> & {
  suiteId: string;
  commit: string;
};
type ScenarioResult = Trace["scenarios"][number];

export async function readReportFile(
  dir: string,
  name: string,
): Promise<unknown> {
  const bytes = await readFile(join(dir, name));
  scan(name, bytes, []);
  return JSON.parse(bytes.toString("utf8"));
}

export function replay(row: ScenarioResult, summary: unknown): Result {
  const { domain, scenarioId, attemptId, runId, browser, pages, redis } = row;
  const scope = {
    scenarioId,
    attemptId: requireRunId(attemptId),
    runId: requireRunId(runId),
  };
  assert.ok(
    typeof browser === "string" &&
      /^[\d.]+$/.test(browser) &&
      domains.includes(domain) &&
      Array.isArray(pages) &&
      pages.length > 0 &&
      row.outcome === "passed" &&
      row.engine === "chromium",
  );
  if (["restart", "resync", "reaper"].includes(scenarioId))
    assert.equal(redis, "external");
  const executions: Execution[] = [],
    evidence: Evidence[] = [];
  for (const operation of row.operations) {
    const { operationKey, operationExecutionId } = operation;
    const execution = { ...scope, operationKey, operationExecutionId };
    executions.push(execution);
    for (const assertion of operation.assertions) {
      const requirementId = requirements.get(operationKey);
      assert.ok(requirementId);
      evidence.push({ ...assertion, ...execution, requirementId });
    }
  }
  // Reuse the same per-execution checks as the PR runner. Do not union
  // incomplete assertions from duplicate keys in other scenarios or rounds.
  const operations = verifyRun(
    { ...scope, domain },
    { executions, evidence },
    summary,
  );
  return { ...scope, domain, browser, pages, redis, operations };
}

export async function verifyTrace(
  dir: string,
  suiteId: string,
  commit: string,
) {
  const trace = (await readReportFile(dir, "traceability.json")) as Trace;
  assert.ok(
    trace.complete === true &&
      trace.suiteId === suiteId &&
      trace.commit === commit,
  );
  const results: Result[] = [];
  for (const row of trace.scenarios) {
    const meta = (await readReportFile(
      dir,
      requireRunId(row.runId) + "/metadata.json",
    )) as Record<string, unknown>;
    assert.ok(
      meta.ok === true &&
        !meta.failure &&
        meta.commit === commit &&
        meta.suiteId === suiteId &&
        meta.runId === row.runId &&
        meta.attemptId === row.attemptId &&
        meta.scenarioId === row.scenarioId &&
        meta.redis === row.redis &&
        meta.browser === row.browser,
    );
    assert.deepEqual(meta.pages, row.pages);
    results.push(replay(row, meta.coverage));
  }
  const rebuilt = traceability(results);
  // Check both directions, including the pinned policies, mandatory assertion
  // keys/categories, every group link, and the zero-credit memory control.
  assert.deepEqual(
    trace,
    JSON.parse(JSON.stringify({ suiteId, commit, ...rebuilt })),
  );
  const markdown = await readFile(join(dir, "traceability.md"));
  scan("traceability.md", markdown, []);
  assert.ok(
    markdown.equals(Buffer.from(traceMarkdown(rebuilt, suiteId, commit))),
    "Traceability summary differs from verified evidence",
  );
  return {
    totals: rebuilt.totals,
    domains: Object.fromEntries(
      domains.map((d) => [d, results.filter((r) => r.domain === d).length]),
    ),
  };
}
