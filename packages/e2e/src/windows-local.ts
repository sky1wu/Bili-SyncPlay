import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { zipSync } from "fflate";
import { execute, type Scenario } from "./runner.js";
import { requireRunId, workspace } from "./run.js";
import { readVerified } from "./suite-report.js";

export type WindowsBrowser = "edge" | "chrome";

export function windowsOptions(args: string[]) {
  if (args[0] === "firefox") {
    if (args.length !== 2 || args[1] !== "--allow-system-access")
      throw Error("Firefox requires explicit system access");
    return { browser: "firefox", sync: true } as const;
  }
  if (args[0] === "clock") {
    const [, browser, option] = args;
    if (
      (browser !== "chrome" && browser !== "edge") ||
      (args.length !== 2 && !(args.length === 3 && option === "--legacy"))
    )
      throw Error("Expected clock, browser and optional --legacy");
    return {
      browser,
      clock: option === "--legacy" ? "legacy" : "current",
      sync: false,
    } as const;
  }
  const [browser, mode] = args;
  if (
    (browser !== "edge" && browser !== "chrome") ||
    (args.length !== 1 && !(args.length === 2 && mode === "--sync"))
  ) {
    throw Error("Expected edge or chrome and a supported local check");
  }
  return { browser, sync: mode === "--sync" } as const;
}

export function requireManualWindows(
  platform: string,
  arch: string,
  keys: string[],
) {
  if (
    platform !== "win32" ||
    arch !== "x64" ||
    keys.some((key) => /^(CI$|GITHUB_|RUNNER_|ACTIONS_)/i.test(key))
  ) {
    throw Error("Expected a manual Windows x64 run outside CI");
  }
}

export function requireCleanCheckout(commit: unknown, cwd = workspace) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  if (
    !commit ||
    git("rev-parse", "HEAD") !== commit ||
    git("status", "--porcelain", "--untracked-files=all") ||
    // buildExtension copies whole trees, including otherwise ignored inputs.
    git(
      "status",
      "--porcelain",
      "--ignored=matching",
      "--",
      "extension/src",
      "extension/scripts",
      "extension/public",
      "packages/protocol/src",
      "server/src",
    )
  ) {
    throw Error("Expected an unchanged, clean Windows checkout");
  }
}

export async function packWindowsReport(
  browser: WindowsBrowser | "firefox" | "chrome-live",
  dir: string,
  files: string[],
  hashes: Record<string, string>,
) {
  const id = requireRunId(basename(dir));
  const entries: Record<string, Uint8Array> = {};
  for (const name of files) {
    entries[name] = await readVerified(dirname(dir), {
      name: id + "/" + name,
      hash: hashes[name],
    });
  }
  const archive = join(dir, browser + "-local.zip");
  await writeFile(archive, zipSync(entries), { flag: "wx" });
  console.log("Local " + browser + " report:", archive);
}

// A missing or unpackageable report is an infrastructure failure, even if
// the browser previously observed a product failure or a site challenge.
export async function runWindowsScenario(
  browser: Parameters<typeof packWindowsReport>[0],
  scenario: Scenario,
) {
  let report: Parameters<typeof packWindowsReport> | undefined;
  let failure: { error: unknown } | undefined;
  try {
    await execute([scenario], undefined, {
      verified: (...args) => {
        report = [browser, ...args];
      },
    });
  } catch (error) {
    failure = { error };
  }
  if (!report) throw Error("No verified Windows report");
  await packWindowsReport(...report);
  return failure;
}
