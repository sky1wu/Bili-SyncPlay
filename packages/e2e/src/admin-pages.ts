import { setTimeout as delay } from "node:timers/promises";
import { until } from "../../../bench/spike/runtime.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import { ADMIN_REFRESH_MS, AdminPage } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";

const getPath = (path: string) => (request: AdminRequest) =>
  request.method === "GET" && request.path === path;
const overviewQuery = getPath("/api/admin/overview");
const readyQuery = getPath("/readyz");
const configQuery = getPath("/api/admin/config");
const announcementQuery = getPath("/api/admin/announcement");

export const adminPages: Scenario = {
  id: "admin-pages",
  sensitive: true,
  async execute(run, output, metadata) {
    const service = await prepareAdminServer(run, output, {
      sessionTtlMs: 3_600_000,
      announcementPollIntervalMs: 500,
    });
    await service.start();
    const session = await launchAdminSession(run, output, service, metadata);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-pages");
    const { operation } = ops;
    const settled = (
      mark: number,
      predicate: (item: AdminRequest) => boolean,
    ) =>
      session
        .since(mark)
        .filter(
          (item) =>
            predicate(item) &&
            (item.status !== undefined || item.failure !== undefined),
        );
    const waitOne = (
      mark: number,
      predicate: (item: AdminRequest) => boolean,
      label: string,
      timeout = 8000,
    ) => until(() => settled(mark, predicate)[0], label, timeout);
    const alertGone = (title: string) =>
      until(
        async () =>
          !(await admin.page
            .locator(".ant-alert")
            .filter({ hasText: title })
            .isVisible()
            .catch(() => false)),
        "alert gone " + title,
      );
    const failedTwice = (
      mark: number,
      predicate: (item: AdminRequest) => boolean,
    ) =>
      until(
        () => {
          const rows = settled(mark, predicate).filter(
            (item) => item.status === 503,
          );
          return rows.length >= 2 ? rows : false;
        },
        "two injected failures",
        9000,
      );

    try {
      await admin.openAdmin();
      await admin.login(service.username, service.password);
      // Navigate away so overview's load operation is driven by a real menu click.
      await admin.clickMenu("config");
      await admin.waitNav("config");
      // Clear the query cache so the upcoming real menu click performs the
      // overview load instead of serving the just-logged-in cached data.
      const setupMark = session.mark();
      await admin.page.reload({ waitUntil: "domcontentloaded" });
      await waitOne(setupMark, configQuery, "config reload setup");
      await admin.waitPath("/admin-next/config");
      await admin.visible("实例与持久化");

      await operation("admin.page.overview.load", async (check) => {
        const mark = session.mark();
        await admin.clickMenu("overview");
        const [overview, ready] = await Promise.all([
          waitOne(mark, overviewQuery, "overview load request"),
          waitOne(mark, readyQuery, "readyz load request"),
        ]);
        await admin.waitNav("overview");
        const ui =
          (await admin.isVisible("连接数")) &&
          (await admin.isVisible("事件统计")) &&
          (await admin.autoRefreshOn());
        await check("initiator-visible", ui);
        await check(
          "server-result",
          overview.status === 200 &&
            ready.status === 200 &&
            overview.bearer === "same" &&
            ready.bearer === "same",
        );
        await check(
          "overview-query",
          overview.method === "GET" &&
            overview.path === "/api/admin/overview" &&
            overview.status === 200,
        );
        await check(
          "readyz-query",
          ready.method === "GET" &&
            ready.path === "/readyz" &&
            ready.status === 200,
        );
      });

      await operation("admin.page.overview.refresh", async (check) => {
        const mark = session.mark();
        await admin.refreshButton().click();
        const [overview, ready] = await Promise.all([
          waitOne(mark, overviewQuery, "overview refresh request"),
          waitOne(mark, readyQuery, "readyz refresh request"),
        ]);
        const ui =
          (await admin.isVisible("连接数")) &&
          (await admin.isVisible("事件统计"));
        await check("initiator-visible", ui);
        await check(
          "server-result",
          overview.status === 200 && ready.status === 200,
        );
        await check("overview-query", overview.status === 200);
        await check("readyz-query", ready.status === 200);
      });

      await operation("admin.page.overview.error-retry", async (check) => {
        const mark = session.mark();
        session.failNext("/api/admin/overview", 2, { status: 503 });
        await admin.refreshButton().click();
        await admin.errorAlert("概览数据加载失败");
        const failures: AdminRequest[] = await failedTwice(mark, overviewQuery);
        await check(
          "initiator-visible",
          (await admin.errorAlert("概览数据加载失败")) &&
            (await admin.retryButton().isVisible()),
        );
        const readyBefore = settled(mark, readyQuery).filter(
          (item) => item.status === 200,
        ).length;
        await admin.retryAfterError("概览数据加载失败");
        const success = await until(
          () =>
            settled(mark, overviewQuery).find((item) => item.status === 200),
          "overview retry success",
        );
        const ready = await until(
          () =>
            settled(mark, readyQuery).filter((item) => item.status === 200)[
              readyBefore
            ],
          "readyz retry success",
        );
        await alertGone("概览数据加载失败");
        await admin.visible("连接数");
        await check(
          "server-result",
          failures.length === 2 &&
            failures.every((item) => item.status === 503) &&
            success.status === 200 &&
            ready.status === 200,
        );
        await check("overview-query", success.status === 200);
        await check("readyz-query", ready.status === 200);
      });

      await operation(
        "admin.page.overview.auto-refresh.disable",
        async (check) => {
          const mark = session.mark();
          await admin.waitAutoRefresh(true);
          await admin.page.locator(".ant-switch").first().click();
          await admin.waitAutoRefresh(false);
          const switchedAt = performance.now();
          const requiredWindow = ADMIN_REFRESH_MS + 1500;
          await delay(requiredWindow + 100);
          const elapsed = performance.now() - switchedAt;
          const uiOff =
            !(await admin.autoRefreshOn()) && (await admin.isVisible("连接数"));
          await check("initiator-visible", uiOff);
          await check(
            "stability-window",
            elapsed >= requiredWindow && !(await admin.autoRefreshOn()),
          );
          await check(
            "overview-query",
            session.started(mark, overviewQuery).length === 0 &&
              (await admin.isVisible("连接数")),
          );
          await check(
            "readyz-query",
            session.started(mark, readyQuery).length === 0 &&
              (await admin.isVisible("连接数")),
          );
        },
      );

      await operation(
        "admin.page.overview.auto-refresh.enable",
        async (check) => {
          const mark = session.mark();
          await admin.page.locator(".ant-switch").first().click();
          await admin.waitAutoRefresh(true);
          const [overview, ready] = await Promise.all([
            waitOne(mark, overviewQuery, "overview poll", 22000),
            waitOne(mark, readyQuery, "readyz poll", 22000),
          ]);
          await check(
            "initiator-visible",
            (await admin.autoRefreshOn()) && (await admin.isVisible("连接数")),
          );
          await check(
            "server-result",
            overview.status === 200 &&
              ready.status === 200 &&
              overview.bearer === "same" &&
              ready.bearer === "same",
          );
          await check("overview-query", overview.status === 200);
          await check("readyz-query", ready.status === 200);
        },
      );

      await operation("admin.page.config.load", async (check) => {
        const mark = session.mark();
        await admin.clickMenu("config");
        const request = await waitOne(mark, configQuery, "config load request");
        await admin.waitNav("config");
        await check(
          "initiator-visible",
          (await admin.isVisible("实例与持久化")) &&
            (await admin.isVisible("限流阈值")),
        );
        await check(
          "server-result",
          request.status === 200 && request.bearer === "same",
        );
        await check(
          "config-query",
          request.method === "GET" &&
            request.path === "/api/admin/config" &&
            request.status === 200,
        );
      });

      await operation("admin.page.config.refresh", async (check) => {
        const mark = session.mark();
        await admin.refreshButton().click();
        const request = await waitOne(mark, configQuery, "config refresh");
        await check(
          "initiator-visible",
          (await admin.isVisible("实例与持久化")) &&
            (await admin.isVisible("限流阈值")),
        );
        await check("server-result", request.status === 200);
        await check("config-query", request.status === 200);
      });

      await operation("admin.page.config.error-retry", async (check) => {
        const mark = session.mark();
        session.failNext("/api/admin/config", 2, { status: 503 });
        await admin.refreshButton().click();
        await admin.errorAlert("配置摘要加载失败");
        const failures: AdminRequest[] = await failedTwice(mark, configQuery);
        await check(
          "initiator-visible",
          (await admin.errorAlert("配置摘要加载失败")) &&
            (await admin.retryButton().isVisible()),
        );
        await admin.retryAfterError("配置摘要加载失败");
        const success = await until(
          () => settled(mark, configQuery).find((item) => item.status === 200),
          "config retry success",
        );
        await alertGone("配置摘要加载失败");
        await admin.visible("实例与持久化");
        await check(
          "server-result",
          failures.length === 2 &&
            failures.every((item) => item.status === 503) &&
            success.status === 200,
        );
        await check("config-query", success.status === 200);
      });

      await operation("admin.page.announcement.load", async (check) => {
        const mark = session.mark();
        await admin.clickMenu("announcement");
        const request = await waitOne(
          mark,
          announcementQuery,
          "announcement load request",
        );
        await admin.waitNav("announcement");
        await admin.visible("当前没有公告");
        await check(
          "initiator-visible",
          (await admin.isVisible("当前公告")) &&
            (await admin.isVisible("发布公告")) &&
            (await admin.isVisible("当前没有公告")),
        );
        await check(
          "server-result",
          request.status === 200 && request.bearer === "same",
        );
        await check(
          "announcement-query",
          request.method === "GET" &&
            request.path === "/api/admin/announcement" &&
            request.status === 200,
        );
      });

      await operation("admin.page.announcement.refresh", async (check) => {
        const mark = session.mark();
        await admin.refreshButton().click();
        const request = await waitOne(
          mark,
          announcementQuery,
          "announcement refresh",
        );
        await check(
          "initiator-visible",
          (await admin.isVisible("当前公告")) &&
            (await admin.isVisible("当前没有公告")),
        );
        await check("server-result", request.status === 200);
        await check("announcement-query", request.status === 200);
      });

      await operation("admin.page.announcement.error-retry", async (check) => {
        const mark = session.mark();
        session.failNext("/api/admin/announcement", 2, { status: 503 });
        await admin.refreshButton().click();
        await admin.errorAlert("公告加载失败");
        const failures: AdminRequest[] = await failedTwice(
          mark,
          announcementQuery,
        );
        await check(
          "initiator-visible",
          (await admin.errorAlert("公告加载失败")) &&
            (await admin.retryButton().isVisible()),
        );
        await admin.retryAfterError("公告加载失败");
        const success = await until(
          () =>
            settled(mark, announcementQuery).find(
              (item) => item.status === 200,
            ),
          "announcement retry success",
        );
        await alertGone("公告加载失败");
        await admin.visible("当前没有公告");
        await check(
          "server-result",
          failures.length === 2 &&
            failures.every((item) => item.status === 503) &&
            success.status === 200,
        );
        await check("announcement-query", success.status === 200);
      });

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F041" &&
              /^admin\.page\.(overview|config|announcement)\./.test(
                item.operationKey,
              ),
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
