import { liveScenario } from "./live-canary.js";
import { liveResult, serialCanary, type PublicPage } from "./live-policy.js";
import { runWindowsScenario, requireManualWindows } from "./windows-local.js";

async function visit(target: PublicPage) {
  return liveResult(
    await runWindowsScenario("chrome-live", liveScenario(target)),
  );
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
