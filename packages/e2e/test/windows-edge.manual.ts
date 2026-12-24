// Explicit local tests only. The default Node test glob never starts Edge.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserContext } from "playwright-core";
import { Diagnostics } from "../src/artifacts.js";
import { requireRemoved } from "../src/run.js";
import { execute } from "../src/runner.js";
import { windowsLoad } from "../src/windows-browser.js";
import { requireManualWindows } from "../src/windows-local.js";

requireManualWindows(process.platform, process.arch, Object.keys(process.env));

const windowsEdge = windowsLoad("edge");

for (const fault of ["page crash", "browser exit"]) {
  test("Edge cleans up after " + fault, async (t) => {
    let observed = false;
    let report: string | undefined;
    const watch = Diagnostics.prototype.watch;
    t.mock.method(
      Diagnostics.prototype,
      "watch",
      async function (
        this: Diagnostics,
        context: BrowserContext,
        role: string,
      ) {
        await watch.call(this, context, role);
        if (fault === "page crash") {
          const page = context.pages()[0];
          const session = await context.newCDPSession(page);
          const crashed = page.waitForEvent("crash");
          // Page.crash can leave its own CDP request pending until session close.
          void session.send("Page.crash").catch(() => {});
          await crashed;
          observed = this.crashed;
        } else {
          await context.browser()!.close();
          observed = !context.browser()?.isConnected();
        }
      },
    );
    await assert.rejects(
      execute([windowsEdge], undefined, {
        verified(dir) {
          report = dir;
        },
      }),
    );
    assert.ok(observed && report);
    const metadata = JSON.parse(
      await readFile(join(report, "metadata.json"), "utf8"),
    );
    assert.equal(metadata.ok, false);
    await requireRemoved(metadata.runId);
  });
}

test("a slow Edge close completes before profile removal", async (t) => {
  const watch = Diagnostics.prototype.watch;
  let closed = false;
  t.mock.method(
    Diagnostics.prototype,
    "watch",
    async function (this: Diagnostics, context: BrowserContext, role: string) {
      await watch.call(this, context, role);
      const close = context.close.bind(context);
      t.mock.method(context, "close", async () => {
        // Keep the actual profile locked past the generic 15 s cleanup limit.
        await sleep(16000);
        await close();
        closed = true;
      });
    },
  );
  await execute([windowsEdge]);
  assert.ok(closed);
});
