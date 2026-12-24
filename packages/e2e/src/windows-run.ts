import { smoke } from "./smoke.js";
import { execute } from "./runner.js";
import { windowsEdge } from "./windows-edge.js";
import { packEdgeReport, requireManualWindows } from "./windows-local.js";

async function runLocalEdge() {
  requireManualWindows(
    process.platform,
    process.arch,
    Object.keys(process.env),
  );
  let report: Parameters<typeof packEdgeReport> | undefined;
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== "--sync"))
      throw Error("Unexpected arguments");
    await execute(
      [args.length ? smoke("windows-edge-sync") : windowsEdge],
      undefined,
      {
        verified: (...args) => {
          report = args;
        },
      },
    );
  } finally {
    if (report) await packEdgeReport(...report);
  }
}

try {
  await runLocalEdge();
} catch {
  // Playwright errors can contain local paths and process arguments.
  console.error(
    "Local Edge check failed. Check Windows x64, a clean checkout outside CI, FFmpeg for sync and any verified report.",
  );
  process.exitCode = 1;
}
