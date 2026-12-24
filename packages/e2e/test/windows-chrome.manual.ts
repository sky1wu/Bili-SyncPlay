// Explicit negative control on a disposable profile. Do not load a user extension.
import assert from "node:assert/strict";
import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createRun, requireRemoved, withRun, workspace } from "../src/run.js";
import { execute } from "../src/runner.js";
import { launchWindows, windowsLoad } from "../src/windows-browser.js";
import { requireManualWindows } from "../src/windows-local.js";

test("Chrome rejects an empty extension directory and releases its profile", async () => {
  requireManualWindows(
    process.platform,
    process.arch,
    Object.keys(process.env),
  );
  // An unavailable CDP method must not count as rejection of an invalid build.
  // The positive control also verifies the clean checkout before and after loading.
  await execute([windowsLoad("chrome")]);
  const run = await createRun(workspace, 45000);
  await withRun(run, async () => {
    const empty = join(run.runtime, "empty-extension");
    await mkdir(empty);
    await assert.rejects(
      launchWindows("chrome", run, empty),
      /Protocol error \(Extensions\.loadUnpacked\):/,
    );
  });
  await requireRemoved(run.id);
  await rmdir(run.artifacts);
});
