import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { platform, release } from "node:os";
import { randomUUID } from "node:crypto";
import { createRun, withRun, workspace, type Run } from "./run.js";
import { Diagnostics } from "./artifacts.js";

function failureKind(error: unknown, crashed: boolean) {
  if (crashed) return "browser";
  if (error instanceof AggregateError) return "cleanup";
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

export interface Scenario {
  id: string;
  sensitive: boolean;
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
    const run = await createRun(workspace, undefined, observer?.suiteId);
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
    let failed = false;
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
      failed = true;
      metadata.failureKind = failureKind(error, output.crashed);
      metadata.failure =
        error instanceof AggregateError
          ? "cleanup or multiple failures"
          : "scenario failed";
      throw error;
    } finally {
      metadata.ended = new Date().toISOString();
      const files = await output.finish(!failed, metadata);
      observer?.verified?.(run.artifacts, files, output.verifiedDigests);
      console.log(scenario.id, run.artifacts);
    }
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
