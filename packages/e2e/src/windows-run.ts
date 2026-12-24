import { smoke } from "./smoke.js";
import { execute } from "./runner.js";
import { windowsLoad } from "./windows-browser.js";
import {
  packWindowsReport,
  requireManualWindows,
  windowsOptions,
} from "./windows-local.js";

async function runLocalBrowser() {
  requireManualWindows(
    process.platform,
    process.arch,
    Object.keys(process.env),
  );
  const { browser, sync } = windowsOptions(process.argv.slice(2));
  const scenario = sync
    ? smoke(`windows-${browser}-sync`)
    : windowsLoad(browser);
  let report: Parameters<typeof packWindowsReport> | undefined;
  try {
    await execute([scenario], undefined, {
      verified: (...args) => {
        report = [browser, ...args];
      },
    });
  } finally {
    if (report) await packWindowsReport(...report);
  }
}

try {
  await runLocalBrowser();
} catch {
  // Playwright errors can contain local paths and process arguments.
  console.error(
    "Local browser check failed. Check Windows x64, a clean checkout outside CI, FFmpeg for sync and any verified report.",
  );
  process.exitCode = 1;
}
