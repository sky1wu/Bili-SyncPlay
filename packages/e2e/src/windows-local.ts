import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { zipSync } from "fflate";
import { requireRunId, workspace } from "./run.js";
import { readVerified } from "./suite-report.js";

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
    )
  ) {
    throw Error("Expected an unchanged, clean Windows checkout");
  }
}

export async function packEdgeReport(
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
  const archive = join(dir, "edge-local.zip");
  await writeFile(archive, zipSync(entries), { flag: "wx" });
  console.log("Local Edge report:", archive);
}
