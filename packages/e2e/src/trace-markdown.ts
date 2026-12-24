import type { traceability } from "./suite-coverage.js";

type Trace = ReturnType<typeof traceability>;
const code = (text: string) => "`" + text + "`";
const link = (id: string) => "[" + id + "](#" + id.toLowerCase() + ")";

const row = (...cells: (string | number)[]) => "| " + cells.join(" | ") + " |";

// Only verified groups link the catalog to the execution evidence in this suite.
export function traceMarkdown(
  report: Trace,
  suiteId: string,
  commit: string,
  failedScenarios: Record<string, string> = {},
) {
  const { requirements, scenarios, operations, totals } = report;
  const rules = new Map(operations.map((op) => [op.operationKey, op]));
  const lines = [
    "# Browser E2E traceability",
    "",
    report.complete
      ? "**Complete matrix**"
      : "**Incomplete run. Diagnostic results only. No coverage credit.**",
    "",
    "Commit " + code(commit) + " · Suite " + code(suiteId),
    "",
    [
      totals.operations + "/" + operations.length + " operations",
      totals.groups + " execution groups",
      totals.scenarios + " verified scenarios",
    ].join(" · "),
    "",
    "Results apply only to this suite. See `traceability.json` for evidence IDs and timestamps.",
  ];
  if (!report.complete && Object.keys(failedScenarios).length) {
    lines.push("", "## Failed scenarios", "");
    for (const [id, kind] of Object.entries(failedScenarios))
      lines.push("- " + code(id) + " · " + code(kind));
  }
  lines.push(
    "",
    "## Requirements",
    "",
    "| Requirement | Verified operations | Scenarios | Controls (no credit) |",
    "| --- | ---: | --- | --- |",
  );
  for (const req of requirements) {
    const count = req.operationKeys.length;
    lines.push(
      row(
        link(req.requirementId),
        count - req.missingOperationKeys.length + "/" + count,
        req.scenarioIds.map(link).join(", ") || "—",
        req.controlScenarioIds.map(link).join(", ") || "—",
      ),
    );
  }
  for (const req of requirements) {
    lines.push(
      "",
      "### " + req.requirementId,
      "",
      "| Priority | Operation | Policy | Required assertion → category | Scenario · execution ID |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const key of req.operationKeys) {
      const op = rules.get(key)!;
      const assertions = op.requiredAssertionKeys.map(
        (k) => code(k) + " → " + code(op.assertions[k]),
      );
      const groups = op.groups.map(
        (g) => link(g.scenarioId) + " · " + code(g.operationExecutionId),
      );
      lines.push(
        row(
          op.priority,
          code(key),
          code(op.assertionPolicy),
          assertions.join("<br>"),
          groups.join("<br>") || "No verified group",
        ),
      );
    }
  }
  lines.push("", "## Scenarios", "");
  for (const s of scenarios) {
    lines.push(
      "### " + s.scenarioId,
      "",
      [
        s.outcome,
        s.automationLayer,
        s.domain,
        s.engine + " " + s.browser,
        "Owner " + code(s.owner),
      ].join(" · "),
      "",
      "Observed pages · " + s.pages.map(code).join(", "),
      "",
      "Run " + code(s.runId) + " · Attempt " + code(s.attemptId),
      "",
    );
    if (!s.operations.length) {
      lines.push(
        "Control only (no operation credit) · " +
          s.requirementIds.map(link).join(", "),
        "",
      );
      continue;
    }
    lines.push(
      "| Requirement | Operation | Execution ID | Passed assertions |",
      "| --- | --- | --- | ---: |",
    );
    for (const op of s.operations) {
      const rule = rules.get(op.operationKey)!;
      lines.push(
        row(
          link(rule.requirementId),
          code(op.operationKey),
          code(op.operationExecutionId),
          op.assertions.length,
        ),
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}
