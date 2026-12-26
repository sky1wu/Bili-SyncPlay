import { firefoxSync } from "./firefox-sync.js";
import { windowsClock } from "./windows-clock.js";
import { smoke } from "./smoke.js";
import { windowsLoad } from "./windows-browser.js";
import {
  runWindowsScenario,
  requireManualWindows,
  windowsOptions,
} from "./windows-local.js";

async function runLocalBrowser() {
  requireManualWindows(
    process.platform,
    process.arch,
    Object.keys(process.env),
  );
  const { browser, sync, clock } = windowsOptions(process.argv.slice(2));
  const scenario =
    browser === "firefox"
      ? firefoxSync
      : clock
        ? windowsClock(browser, clock === "legacy")
        : sync
          ? smoke(`windows-${browser}-sync`)
          : windowsLoad(browser);
  const failure = await runWindowsScenario(browser, scenario);
  if (failure) throw failure.error;
}

try {
  await runLocalBrowser();
} catch {
  // Playwright errors can contain local paths and process arguments.
  console.error(
    "Local browser check failed. Check Windows x64, a clean checkout outside CI, FFmpeg for playback, Ubuntu WSL for clock or Firefox checks and any verified report.",
  );
  process.exitCode = 1;
}
