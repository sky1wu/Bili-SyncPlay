import assert from "node:assert/strict";
import type { Route } from "playwright-core";
import { bounded, until } from "../../../bench/spike/runtime.mjs";
import type { AdminRequest, AdminSession } from "./admin-browser.js";

export function assertLateResponse(
  old: AdminRequest,
  current: AdminRequest,
  releasedAt: number,
) {
  assert.ok(
    old.seq < current.seq &&
      current.status === 200 &&
      current.settledAt !== undefined &&
      current.settledAt <= releasedAt &&
      old.status === 200 &&
      !old.failure &&
      old.settledAt !== undefined &&
      old.settledAt >= releasedAt,
    "Expected a distinct, successful old GET delivered after the new result",
  );
}

// Only the first GET is held. Subsequent refreshes and real UI writes use
// normal routing. Bind the proof to Playwright's request object, not a URL.
export async function withStaleAnnouncement(
  session: AdminSession,
  previousId: string,
  refresh: () => Promise<void>,
  change: () => Promise<AdminRequest>,
  isCurrent: () => Promise<boolean>,
  stabilityMs: number,
) {
  const path = new URL("/api/admin/announcement", session.page.url()).href;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let claimed = false,
    failed = false,
    delivered = false;
  let captured: AdminRequest | undefined;
  const handle = async (route: Route) => {
    const request = route.request();
    if (claimed || request.method() !== "GET") return route.fallback();
    claimed = true;
    try {
      const record = session.recordFor(request);
      const response = await route.fetch({ timeout: 5000 });
      if (
        !record ||
        response.status() !== 200 ||
        (await response.json()).data?.announcement?.id !== previousId
      )
        throw Error("Wrong initial announcement");
      captured = record;
      await gate;
      await route.fulfill({ response });
      const actual = await request.response();
      delivered = !!actual && (await actual.finished()) === null;
      failed = !delivered;
    } catch {
      failed = true;
      await route.abort().catch(() => undefined);
    }
  };
  await session.page.route(path, handle);
  try {
    await refresh();
    const old: AdminRequest = await until(
      () => {
        if (failed) throw Error("Could not capture stale announcement GET");
        return captured;
      },
      "capture stale announcement GET",
      6500,
    );
    const current = await change();
    assert.ok(await isCurrent(), "New announcement not visible before release");
    assert.equal(old.status, undefined, "Old GET escaped the gate");
    const releasedAt = performance.now();
    release();
    await until(
      () => {
        if (failed) throw Error("Stale announcement GET failed");
        return delivered;
      },
      "complete stale announcement GET",
      5000,
    );
    assertLateResponse(old, current, releasedAt);
    const start = performance.now();
    await until(
      async () => {
        assert.ok(
          await isCurrent(),
          "Stale announcement overwrote confirmed state",
        );
        return performance.now() - start >= stabilityMs;
      },
      "confirmed announcement stability",
      stabilityMs + 3000,
    );
  } finally {
    release();
    await bounded(
      session.page.unroute(path, handle),
      "remove announcement gate",
      3000,
    );
  }
}
