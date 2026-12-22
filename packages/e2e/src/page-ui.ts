import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { videos } from "./site.js";
import { scenario } from "./session.js";

function mountedOnBody(element: Element) {
  const root = element.getRootNode();
  return (
    root instanceof ShadowRoot && root.host.parentElement === document.body
  );
}

export const pageUI = scenario("page-ui", ["REQ-F028"], async (s) => {
  const { owner, member, peer, visible, ops, service } = s;
  const inspect = await s.room();
  const page = owner.page;
  const button = page.locator(".share-button"),
    popover = page.locator(".share-popover");
  await member.receive(() => button.click());
  await member.page.waitForURL(videos[0].url);
  await peer().ready(videos[0]);
  const before = await button.boundingBox();
  assert.ok(before);
  await visible("page-ui.share-button-drag", async () => {
    const x = before.x + before.width / 2,
      y = before.y + before.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 90, y - 45, { steps: 10 });
    await page.mouse.up();
    const after = await button.boundingBox();
    return (
      !!after &&
      after.x < before.x - 60 &&
      (await inspect()).members.length === 2
    );
  });
  await page.mouse.move(5, 5);
  await popover.waitFor({ state: "hidden" });
  await visible("page-ui.settings-popover.open", async () => {
    await button.hover();
    await popover.waitFor();
    return (await popover.getAttribute("role")) === "dialog";
  });
  await ops.operation("page-ui.settings-popover.close", async (check) => {
    await page.mouse.move(5, 5);
    await popover.waitFor({ state: "hidden" });
    await check("hidden", await popover.isHidden());
    await check("button-operable", await button.isEnabled());
    await check("initiator-visible", await button.isVisible());
  });
  const full = page.locator(".bpx-player-container");
  await ops.operation("page-ui.fullscreen-mount", async (check) => {
    await page.locator("#full").click();
    await page.waitForFunction(
      () =>
        document.fullscreenElement ===
        document.querySelector(".bpx-player-container"),
    );
    await check("enter", true);
    await button.waitFor({ state: "detached" });
    await check("button-removed", (await button.count()) === 0);
    await visible("page-ui.toast", async () => {
      await peer().control("Play");
      await full
        .locator(".toast")
        .filter({ hasText: /started playback|开始播放/ })
        .last()
        .waitFor();
      return await full
        .locator(".toast")
        .filter({ hasText: /started playback|开始播放/ })
        .last()
        .isVisible();
    });
    await check(
      "fullscreen-toast",
      await full
        .locator(".toast")
        .filter({ hasText: /started playback|开始播放/ })
        .last()
        .isVisible(),
    );
    await check("initiator-visible", await full.isVisible());
  });
  await ops.operation("page-ui.fullscreen-exit-remount", async (check) => {
    await page.locator("#exit").click();
    await page.waitForFunction(() => document.fullscreenElement === null);
    await check("exit", true);
    await button.waitFor();
    await member.page.waitForFunction(
      () => document.querySelector("video")!.currentTime > 1,
    );
    await peer().control("Rate");
    const toast = page.locator(".toast").filter({ hasText: /1\.5/ }).last();
    await until(
      async () =>
        (await full.locator(".toast").count()) === 0 &&
        (await toast.isVisible()),
      "new body toast",
    );
    await check(
      "old-host-gone",
      (await full.locator("#toast-stack").count()) === 0,
    );
    await check("body-toast", await toast.evaluate(mountedOnBody));
    await button.hover();
    await popover.waitFor();
    await check(
      "button-operable",
      (await popover.isVisible()) && (await button.evaluate(mountedOnBody)),
    );
    await check("initiator-visible", await button.isVisible());
  });
  await ops.operation(
    "page-ui.settings-popover.quick-disable",
    async (check) => {
      await popover.locator(".quick-toggle-track").click();
      await button.waitFor({ state: "detached" });
      await check("initiator-visible", (await button.count()) === 0);
      const p = await owner.open(service.url);
      await check(
        "setting-persisted",
        !(await p.setting()) && (await p.savedButton(false)),
      );
      await p.close();
    },
  );
});
