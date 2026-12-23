import { launchAdminSession } from "./admin-browser.js";
import { AdminPage, NAV_TARGETS, type NavKey } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";

const navKeys = Object.keys(NAV_TARGETS) as NavKey[];

export const adminNavigation: Scenario = {
  id: "admin-navigation",
  sensitive: true,
  async execute(run, output, metadata) {
    const service = await prepareAdminServer(run, output, {
      sessionTtlMs: 3_600_000,
      announcementPollIntervalMs: 500,
    });
    await service.start();
    const session = await launchAdminSession(run, output, service, metadata);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-navigation");
    try {
      await admin.openAdmin();
      await admin.login(service.username, service.password);
      // Start from a page other than overview so the first real menu click
      // causes a route transition rather than a no-op.
      await admin.clickMenu("config");
      await admin.waitNav("config");

      for (const key of navKeys) {
        await ops.operation("admin.navigation." + key, async (check) => {
          const target = NAV_TARGETS[key];
          const before = admin.path();
          const item = admin.menuItem(target.label);
          const itemVisible = await item.isVisible();
          await item.click();
          await admin.waitNav(key);
          const path = admin.path();
          const title = await admin.title();
          const selected = await admin.selectedMenuLabels();
          const page = await admin.isVisible(target.marker);
          await check(
            "menu-click",
            itemVisible && before !== target.path && path === target.path,
          );
          await check("path", path === target.path);
          await check("title", title === target.label);
          await check(
            "selected",
            selected.length === 1 && selected[0] === target.label,
          );
          await check("page", page);
          await check(
            "initiator-visible",
            path === target.path &&
              title === target.label &&
              selected.length === 1 &&
              selected[0] === target.label &&
              page,
          );
        });
      }

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F041" &&
              item.operationKey.startsWith("admin.navigation."),
          )
          .map((item) => item.operationKey),
      );
    } finally {
      await ops.save();
      await output.json("admin", {
        requests: session.requests,
        tokenCaptured: session.token.length > 0,
      });
      await output.json("server", { events: await service.collectEvents() });
      if (!session.page.isClosed()) await output.capture(session.page, "admin");
    }
  },
};
