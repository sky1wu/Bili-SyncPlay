import { appendFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { execute } from "./runner.js";
import { suites } from "./suites.js";
import { smoke } from "./smoke.js";

const { values } = parseArgs({ options: { scenario: { type: "string" } } });
const scenarios =
  values.scenario === "audible" ? [smoke("audible")] : suites.smoke;
const approved: string[] = [];
const started = performance.now(),
  usage = process.cpuUsage();
try {
  await execute(scenarios, values.scenario, {
    verified: (root, files) => {
      for (const name of files) approved.push(join(root, name));
    },
  });
} finally {
  const cpu = process.cpuUsage(usage);
  const sizes = await Promise.all(
    approved.map(async (path) => (await stat(path)).size),
  );
  const elapsedMs = Math.round(performance.now() - started);
  console.log(
    JSON.stringify({
      elapsedMs,
      runnerCpuMs: Math.round((cpu.user + cpu.system) / 1000),
      runnerPeakRssKiB: process.resourceUsage().maxRSS,
      artifactBytes: sizes.reduce((a, b) => a + b, 0),
    }),
  );
  // Never upload a wildcard over diagnostics from earlier or rejected runs.
  if (approved.length && process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      "artifacts<<END_OF_VERIFIED_FILES\n" +
        approved.join("\n") +
        "\nEND_OF_VERIFIED_FILES\n",
    );
  }
}
if (performance.now() - started > 300000)
  throw Error("Smoke exceeded five minutes");
