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
    await execute([windowsEdge], undefined, {
      verified: (...args) => {
        report = args;
      },
    });
  } finally {
    if (report) await packEdgeReport(...report);
  }
}

try {
  await runLocalEdge();
} catch {
  // Playwright errors can contain local paths and process arguments.
  console.error(
    "Local Edge check failed. Check Windows x64, a clean checkout outside CI and any verified report.",
  );
  process.exitCode = 1;
}
