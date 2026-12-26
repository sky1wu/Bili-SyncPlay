import { AssertionError } from "node:assert";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { platform, release } from "node:os";
import { randomUUID } from "node:crypto";
import { catalog } from "./catalog.js";
import {
  createRun,
  requireRemoved,
  withRun,
  workspace,
  type Run,
} from "./run.js";
import { Diagnostics } from "./artifacts.js";

function failureKind(error: unknown, crashed: boolean) {
  if (crashed) return "browser";
  if (error instanceof AggregateError) return "cleanup";
  if (error instanceof AssertionError) return "assertion";
  const message = error instanceof Error ? error.message : "";
  if (
    /crash|browser has been closed|browserType\.launch|executable doesn.t exist/i.test(
      message,
    )
  )
    return "browser";
  if (/Redis/i.test(message)) return "redis";
  if (/timed out|timeout/i.test(message)) return "timeout";
  if (/assertion/i.test(message)) return "assertion";
  return "scenario";
}

export interface Rejection {
  kind: "runtime-cleanup" | "artifact" | "scan";
  step: string;
  browser: string;
}
export function safeFailureStep(name?: string) {
  if (!name) return "setup-or-cleanup";
  return ["owner", "member", "scenario"].includes(name) ||
    catalog.some((o) => o.operationKey === name)
    ? name
    : "scenario";
}
export function browserVersion(value: unknown) {
  return typeof value === "string" && /^[0-9.]{1,40}$/.test(value)
    ? value
    : "unknown";
}
export interface Scenario {
  id: string;
  sensitive: boolean;
  cleanupTimeoutMs?: number;
  result?: (failure?: { error: unknown }) => {
    outcome: string;
    reason?: string;
  };
  execute(
    run: Run,
    output: Diagnostics,
    metadata: Record<string, unknown>,
  ): Promise<void>;
}
export async function execute(
  scenarios: Scenario[],
  selection?: string,
  observer?: {
    suiteId?: string;
    rejected?: (failure: Rejection) => void;
    started?: (scenario: string, runId: string, attemptId: string) => void;
    verified?: (
      dir: string,
      files: string[],
      digests: Record<string, string>,
    ) => void;
  },
) {
  const selected = scenarios.filter(
    (s) => selection === undefined || s.id === selection,
  );
  if (
    !selected.length ||
    new Set(selected.map((s) => s.id)).size !== selected.length
  )
    throw Error("No unique scenarios selected");
  const paths: string[] = [];
  for (const scenario of selected) {
    const run = await createRun(
      workspace,
      scenario.cleanupTimeoutMs,
      observer?.suiteId,
    );
    const output = new Diagnostics(run, scenario.sensitive);
    const metadata: Record<string, unknown> = {
      scenarioId: scenario.id,
      suiteId: observer?.suiteId,
      attemptId: randomUUID(),
      seed: randomUUID(),
      os: [platform(), release()],
      operationExecutionId: null,
      started: new Date().toISOString(),
    };
    let failure: { error: unknown } | undefined;
    try {
      await withRun(run, async () => {
        observer?.started?.(scenario.id, run.id, String(metadata.attemptId));
        metadata.commit = execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: workspace,
          encoding: "utf8",
        }).trim();
        await output.step("scenario", () =>
          scenario.execute(run, output, metadata),
        );
      });
      if (output.crashed) throw Error("Browser page crashed");
    } catch (error) {
      failure = { error };
      metadata.failureKind = failureKind(error, output.crashed);
      metadata.failure =
        error instanceof AggregateError
          ? "cleanup or multiple failures"
          : "scenario failed";
    }
    metadata.ended = new Date().toISOString();
    if (scenario.result) metadata.result = scenario.result(failure);
    let removed = false;
    try {
      await requireRemoved(run.id);
      removed = true;
      const files = await output.finish(!failure, metadata);
      observer?.verified?.(run.artifacts, files, output.verifiedDigests);
    } catch (error) {
      // Diagnostics could not be trusted. Send only fixed labels over IPC.
      observer?.rejected?.({
        kind: removed ? output.failureStage : "runtime-cleanup",
        step: output.firstFailedStep
          ? safeFailureStep(output.firstFailedStep)
          : "finalize",
        browser: browserVersion(metadata.browser),
      });
      throw error;
    }
    console.log(scenario.id, run.artifacts);
    if (failure) throw failure.error;
    paths.push(run.artifacts);
  }
  return paths;
}

export async function matrix(
  scenarios: Scenario[],
  verify: (keys: Iterable<string>) => number,
) {
  const { values } = parseArgs({ options: { scenario: { type: "string" } } });
  const paths = await execute(scenarios, values.scenario);
  if (values.scenario) return;
  const keys = new Set<string>();
  for (const path of paths) {
    const records = JSON.parse(
      await readFile(join(path, "evidence.json"), "utf8"),
    );
    for (const op of records.executions) keys.add(op.operationKey);
  }
  console.log(
    "Verified",
    verify(keys),
    "distinct operations across",
    paths.length,
    "scenarios",
  );
}
