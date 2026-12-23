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
    rejected(rejection) {
      process.send?.({ rejection });
    },
    verified(_root, _files, digests) {
      process.send?.({ files: digests });
    },
  });
}

try {
  await run(domain);
} catch {
  // Raw failures may contain credentials. The receipt supplies safe details.
  process.exitCode = 1;
}
