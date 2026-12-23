import { execute } from "./runner.js";
import { domains, suites, type Domain } from "./suites.js";
import { requireRunId } from "./run.js";

const suiteId = requireRunId(process.argv[2]);
const domain = domains.find((d) => d === process.argv[3]);
if (!domain || !process.send) throw Error("Expected a suite worker");

async function run(name: Domain) {
  await execute(suites[name], undefined, {
    suiteId,
    started(scenarioId, runId, attemptId) {
      process.send?.({ scenarioId, runId, attemptId });
    },
    verified(_root, _files, digests) {
      process.send?.({ files: digests });
    },
  });
}

try {
  await run(domain);
} catch (error) {
  // Raw Playwright failures can contain form input, an invite or headers.
  const blocked =
    error instanceof Error &&
    error.message.startsWith("Blocked unsafe diagnostic");
  process.send({
    failure: blocked ? "diagnostic-rejected" : "scenario-failed",
  });
  process.exitCode = 1;
}
