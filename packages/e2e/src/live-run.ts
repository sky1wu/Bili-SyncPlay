import { execute } from "./runner.js";
import { liveScenario } from "./live-canary.js";
import { liveResult, serialCanary, type PublicPage } from "./live-policy.js";
import { packWindowsReport, requireManualWindows } from "./windows-local.js";

async function visit(target: PublicPage) {
  let report: Parameters<typeof packWindowsReport> | undefined;
  let failure: { error: unknown } | undefined;
  try {
    await execute([liveScenario(target)], undefined, {
      verified: (...args) => {
        report = ["chrome-live", ...args];
      },
    });
  } catch (error) {
    failure = { error };
  }
  if (!report) throw Error("No verified live report");
  await packWindowsReport(...report);
  return liveResult(failure);
}

try {
  requireManualWindows(
    process.platform,
    process.arch,
    Object.keys(process.env),
  );
  if (process.argv.length !== 2) throw Error("No arguments allowed");
  const summary = await serialCanary(visit);
  console.log(JSON.stringify(summary));
  process.exitCode = summary.exitCode;
} catch {
  console.error(
    "Live canary infrastructure error. Use a clean Windows checkout outside automation with no extra arguments.",
  );
  process.exitCode = 1;
}
