import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { suiteDirectory } from "./run.js";
import { readVerified, writeReport } from "./suite-report.js";

export function parseUsage(log: string) {
  const line = log.trim().split("\n").at(-1) ?? "";
  const match =
    /^Matrix elapsed ([\d.]+) s, CPU user ([\d.]+) s, system ([\d.]+) s, peak process RSS (\d+) KiB$/.exec(
      line,
    );
  assert.ok(match, "Missing browser resource sample");
  const [matrixSeconds, userSeconds, systemSeconds, peakRssKiB] = match
    .slice(1)
    .map(Number);
  assert.ok(
    [matrixSeconds, userSeconds, systemSeconds, peakRssKiB].every(
      Number.isFinite,
    ) &&
      matrixSeconds > 0 &&
      peakRssKiB > 0,
  );
  return { matrixSeconds, userSeconds, systemSeconds, peakRssKiB };
}

// Create a small first-attempt record using only numeric metrics and IDs.
// It lives beside the verified files so upload-artifact preserves their layout.
export async function roundFile(
  suiteId: string,
  commit: string,
  verifiedBytes: number,
) {
  const {
    SOAK_ROUND,
    GITHUB_RUN_ID,
    GITHUB_RUN_ATTEMPT,
    RUNNER_TEMP,
    REDIS_CHECK,
  } = process.env;
  const round = Number(SOAK_ROUND);
  assert.ok(
    Number.isInteger(round) &&
      round >= 1 &&
      round <= 100 &&
      RUNNER_TEMP &&
      GITHUB_RUN_ID,
  );
  const usage = parseUsage(
    await readFile(join(RUNNER_TEMP, "browser-time"), "utf8"),
  );
  const dir = await suiteDirectory(suiteId);
  const file = await writeReport(
    dir,
    "round.json",
    JSON.stringify({
      suiteId,
      commit,
      round,
      runId: GITHUB_RUN_ID,
      attempt: Number(GITHUB_RUN_ATTEMPT),
      redisClean: REDIS_CHECK === "success",
      verifiedBytes,
      ...usage,
    }),
  );
  const data = await readVerified(dir, file);
  return { path: join(dir, file.name), bytes: data.length };
}
