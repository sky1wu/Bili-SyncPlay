import assert, { AssertionError } from "node:assert/strict";
import { userInfo } from "node:os";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { requireRunId, workspace } from "./run.js";
import { firefoxSync } from "./firefox-sync.js";
import { windowsClock } from "./windows-clock.js";
import { smoke } from "./smoke.js";
import { liveResult, serialCanary } from "./live-policy.js";
import { liveScenario } from "./live-canary.js";
import {
  requireCleanCheckout,
  requireManualWindows,
  runWindowsScenario,
} from "./windows-local.js";
import { stableKeys, type Batch } from "./browser-control.js";

// Only the isolated worker can run this command. The external controller
// must verify the checkout BEFORE installation and the VM after shutdown.
export async function batch(
  commit: string,
  id: string,
  work: typeof runWindowsScenario,
  wait?: Parameters<typeof serialCanary>[1],
) {
  const started = Date.now();
  const scenarios = {
    chrome: smoke("windows-chrome-sync"),
    edge: smoke("windows-edge-sync"),
    firefox: firefoxSync,
    chromeClock: windowsClock("chrome", false),
    edgeClock: windowsClock("edge", false),
  };
  const stable: Batch["stable"] = {
    chrome: "not-run",
    edge: "not-run",
    firefox: "not-run",
    chromeClock: "not-run",
    edgeClock: "not-run",
  };
  const live: Batch["live"] = {
    video: "not-run",
    festival: "not-run",
    bangumi: "not-run",
  };
  // Classify the original exception only after diagnostic validation.
  async function checked(...args: Parameters<typeof work>) {
    try {
      return await work(...args);
    } catch {
      return { error: Error("Unverified report") };
    }
  }
  for (const key of stableKeys) {
    const browser =
      key === "firefox"
        ? "firefox"
        : key.startsWith("edge")
          ? "edge"
          : "chrome";
    const failure = await checked(browser, scenarios[key]);
    stable[key] = !failure
      ? "passed"
      : failure.error instanceof AssertionError
        ? "product-failed"
        : "infrastructure-error";
    if (stable[key] === "infrastructure-error")
      return { id, commit, started, ended: Date.now(), live, stable };
  }
  const summary = await serialCanary(
    async (target) =>
      liveResult(await checked("chrome-live", liveScenario(target))),
    wait,
  );
  for (const r of summary.results) live[r.kind] = r.result.outcome;
  return { id, commit, started, ended: Date.now(), live, stable };
}
async function run() {
  requireManualWindows(
    process.platform,
    process.arch,
    Object.keys(process.env),
  );
  const [commit, id, option] = process.argv.slice(2);
  assert.ok(process.argv.length === 5 && option === "--allow-system-access");
  assert.match(commit, /^[0-9a-f]{40}$/);
  requireRunId(id);
  assert.equal(userInfo().username.toLowerCase(), "bilisyncplaye2e");
  const dir = await realpath(workspace);
  assert.equal(dir, "C:\\BiliSyncPlayE2E\\revision");
  requireCleanCheckout(commit);
  const root = join(dir, ".tmp", "batch-" + id);
  await mkdir(join(dir, ".tmp"), { recursive: true });
  assert.equal(await realpath(join(dir, ".tmp")), join(dir, ".tmp"));
  await mkdir(root);
  const result = await batch(commit, id, runWindowsScenario);
  requireCleanCheckout(commit);
  await writeFile(join(root, "receipt.json"), JSON.stringify(result), {
    flag: "wx",
  });
  if (
    Object.values(result.stable).some((r) => r !== "passed") ||
    Object.values(result.live).some(
      (r) => r === "infrastructure-error" || r === "product-failed",
    )
  )
    process.exitCode = 1;
  else if (Object.values(result.live).some((r) => r !== "passed"))
    process.exitCode = 2;
}
if (import.meta.main) {
  try {
    await run();
  } catch {
    console.error("Dedicated Windows batch failed. No release credit.");
    process.exitCode = 1;
  }
}
