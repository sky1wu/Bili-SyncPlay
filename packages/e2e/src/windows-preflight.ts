import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Run from a trusted image outside Actions, before and after the job. Never
// echo probe output, environment names/values or child-process diagnostics.
const checks = [
  "isolatedDirectory",
  "emptyDirectory",
  "browsersInstalled",
  "noBrowserProcesses",
] as const;

function probe(): unknown {
  const script = fileURLToPath(new URL("./windows-host.ps1", import.meta.url));
  const result = execFileSync(
    String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", script],
    { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(result);
}

export function preflight(
  platform: string,
  arch: string,
  environmentKeys: string[],
  inspect: () => unknown,
): string[] {
  if (platform !== "win32" || arch !== "x64") return ["windowsX64"];
  if (
    environmentKeys.some((key) =>
      /^(?:GITHUB_|ACTIONS_|RUNNER_|GH_|SSH_|BILI_|BILIBILI_)|TOKEN|COOKIE|PASSWORD|SECRET|PRIVATE_KEY|API_KEY|REDIS_URL/i.test(
        key,
      ),
    )
  )
    return ["cleanEnvironment"];
  try {
    const result = inspect();
    if (!result || typeof result !== "object") return ["hostProbe"];
    if (
      !Object.hasOwn(result, "dedicatedLocalUser") ||
      Reflect.get(result, "dedicatedLocalUser") !== true
    ) {
      return ["dedicatedLocalUser"];
    }
    const failures: string[] = checks.filter(
      (name) =>
        !Object.hasOwn(result, name) || Reflect.get(result, name) !== true,
    );
    const users = "S-1-5-32-545";
    const groups =
      Object.hasOwn(result, "groups") && Reflect.get(result, "groups");
    if (
      !Array.isArray(groups) ||
      !groups.every(
        (sid) => typeof sid === "string" && /^S-1-\d+(-\d+)+$/.test(sid),
      ) ||
      !groups.includes(users) ||
      // Reject other built-in aliases, local/domain groups and the local
      // administrator marker. Logon and integrity SIDs are not extra roles.
      groups.some((sid) => sid !== users && /^S-1-5-(?:32-|21-|114$)/.test(sid))
    ) {
      failures.push("nonAdmin");
    }
    return failures;
  } catch {
    return ["hostProbe"];
  }
}

if (import.meta.main === undefined) throw Error("Node.js 22.22+ LTS required");
if (import.meta.main) {
  const failures = preflight(
    process.platform,
    process.arch,
    Object.keys(process.env),
    probe,
  );
  if (failures.length) {
    console.error("Windows host preflight failed: " + failures.join(", "));
    process.exitCode = 1;
  } else {
    console.log("Windows host preflight passed (local checks only)");
  }
}
