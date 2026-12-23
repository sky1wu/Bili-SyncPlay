import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const authority =
  "docs/design/automated-real-browser-testing-requirements.zh-CN.md";

export function needsBrowser(paths) {
  return (
    paths.length === 0 ||
    paths.some((path) => {
      if (path === authority) return true;
      return !/^(?:docs\/.+\.md|(?:README(?:\.zh-CN)?|CONTRIBUTING)\.md)$/.test(
        path,
      );
    })
  );
}

export function changedPaths(base) {
  if (!/^[0-9a-f]{40}$/.test(base) || /^0+$/.test(base)) return [];
  try {
    // In PRs HEAD is the tested merge commit. Treat renames as delete + add
    // so moving code into docs cannot hide the original path.
    const changed = execFileSync(
      "git",
      ["diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--"],
      { encoding: "utf8" },
    );
    return changed.split("\0").filter(Boolean);
  } catch {
    // An unavailable base or a truncated diff must run the full gate.
    return [];
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const run = needsBrowser(changedPaths(process.env.BROWSER_BASE_SHA ?? ""));
  console.log(run ? "Full browser matrix" : "Documentation only");
  appendFileSync(process.env.GITHUB_OUTPUT, "run=" + run + "\n");
}
