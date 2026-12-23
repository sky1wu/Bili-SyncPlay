import { setTimeout as delay } from "node:timers/promises";
import { until } from "../../../bench/spike/runtime.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import {
  SEED_SERVER_OPTIONS,
  auditList,
  seedRooms,
  type Clock,
} from "./admin-fixtures.js";
import { ADMIN_REFRESH_MS, AdminPage } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";
import { SEED_ORIGIN } from "./seed.js";

const isAudit = (request: AdminRequest) =>
  request.method === "GET" && request.path === "/api/admin/audit-logs";

const pickerFormat = (ms: number) => {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    " " +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes()) +
    ":" +
    pad(date.getSeconds())
  );
};

export const adminAudit: Scenario = {
  id: "admin-audit",
  sensitive: true,
  async execute(run, output, metadata) {
    const clock: Clock = { now: Date.now() };
    const start = Math.floor(Date.now() / 1000) * 1000;
    const service = await prepareAdminServer(run, output, {
      now: () => clock.now,
      sessionTtlMs: 3_600_000,
      announcementPollIntervalMs: 300,
      ...SEED_SERVER_OPTIONS,
    });
    await service.start([SEED_ORIGIN]);
    const seeded = await seedRooms(service, clock, start);
    run.defer(() => seeded.close());
    const targetRoom = seeded.active[0]!;
    const targetId = targetRoom.code;
    const token = seeded.token;
    const published = await service.api(token, "announcement", {
      method: "POST",
      body: {
        level: "info",
        message: "Audit seed announcement",
        expiresAt: Date.now() + 3_600_000,
      },
    });
    if (published.status !== 200) throw Error("Audit announcement seed failed");
    const withdrawn = await service.api(token, "announcement/withdraw", {
      method: "POST",
      body: { reason: "audit seed withdraw" },
    });
    if (withdrawn.status !== 200) throw Error("Audit withdraw seed failed");
    for (let index = 0; index < 24; index++) {
      const cleared = await service.api(
        token,
        "rooms/" + encodeURIComponent(targetId) + "/clear-video",
        { method: "POST", body: { reason: "audit seed reason " + index } },
      );
      if (cleared.status !== 200)
        throw Error("Audit clear-video seed failed: " + cleared.status);
    }

    const session = await launchAdminSession(run, output, service, metadata);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-audit");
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
    const rows = async () => admin.rowKeys(await admin.auditTable());
    const waitRows = async (count: number, label: string) =>
      until(async () => {
        const keys = await rows();
        return keys.length === count ? keys : false;
      }, label);
    const reloadAudit = async () => {
      // Setup-only reset between independent filter operations: a full
      // navigation clears drafts, URL filters and the query cache.
      await admin.page.goto(service.adminUrl + "audit-logs", {
        waitUntil: "domcontentloaded",
      });
      await admin.waitPath("/admin-next/audit-logs");
      await admin.waitNav("audit");
      await waitRows(20, "audit default rows");
    };
    let rangeFrom = 0;
    let rangeTo = 0;

    try {
      await admin.openAdmin();
      await admin.login(service.username, service.password);

      await operation("admin.page.audit.load", async (check) => {
        const mark = session.mark();
        await admin.clickMenu("audit");
        const request = await waitOne(mark, isAudit, "audit load request");
        await admin.waitNav("audit");
        const keys = await waitRows(20, "audit loaded rows");
        const total = await admin.page
          .locator(".ant-pagination-total-text")
          .innerText();
        await check(
          "initiator-visible",
          keys.length === 20 &&
            total.startsWith("共 ") &&
            (await admin.page.getByPlaceholder("操作人").isVisible()),
        );
        await check(
          "server-result",
          request.status === 200 && request.bearer === "same",
        );
        await check(
          "audit-query",
          request.method === "GET" &&
            request.path === "/api/admin/audit-logs" &&
            request.status === 200,
        );
      });

      await operation("admin.page.audit.refresh", async (check) => {
        const mark = session.mark();
        await admin.refreshButton().click();
        const request = await waitOne(mark, isAudit, "audit refresh request");
        await waitRows(20, "audit refresh rows");
        await check(
          "initiator-visible",
          (await admin.isVisible("审计日志")) &&
            (await admin.page.getByPlaceholder("操作人").isVisible()),
        );
        await check("server-result", request.status === 200);
        await check("audit-query", request.status === 200);
      });

      await operation("admin.page.audit.error-retry", async (check) => {
        const mark = session.mark();
        session.failNext("/api/admin/audit-logs", 2, { status: 503 });
        await admin.refreshButton().click();
        await admin.errorAlert("审计日志加载失败");
        const failures: AdminRequest[] = await until(() => {
          const value = settled(mark, isAudit).filter(
            (item) => item.status === 503,
          );
          return value.length >= 2 ? value : false;
        }, "two failed audit attempts");
        await check(
          "initiator-visible",
          (await admin.errorAlert("审计日志加载失败")) &&
            (await admin.retryButton().isVisible()),
        );
        await admin.retryAfterError("审计日志加载失败");
        const success = await until(
          () => settled(mark, isAudit).find((item) => item.status === 200),
          "audit retry success",
        );
        await alertGone("审计日志加载失败");
        await waitRows(20, "audit restored rows");
        await check(
          "server-result",
          failures.length === 2 &&
            failures.every((item) => item.status === 503) &&
            success.status === 200,
        );
        await check("audit-query", success.status === 200);
      });

      await operation(
        "admin.page.audit.auto-refresh.disable",
        async (check) => {
          const mark = session.mark();
          await admin.waitAutoRefresh(true);
          await admin.page.locator(".ant-switch").first().click();
          await admin.waitAutoRefresh(false);
          const switchedAt = performance.now();
          const requiredWindow = ADMIN_REFRESH_MS + 1500;
          await delay(requiredWindow + 100);
          const elapsed = performance.now() - switchedAt;
          await check(
            "initiator-visible",
            !(await admin.autoRefreshOn()) &&
              (await admin.page.getByPlaceholder("操作人").isVisible()),
          );
          await check(
            "stability-window",
            elapsed >= requiredWindow && !(await admin.autoRefreshOn()),
          );
          await check(
            "audit-query",
            session.started(mark, isAudit).length === 0 &&
              (await rows()).length === 20,
          );
        },
      );

      await operation("admin.page.audit.auto-refresh.enable", async (check) => {
        const mark = session.mark();
        await admin.page.locator(".ant-switch").first().click();
        await admin.waitAutoRefresh(true);
        const request = await waitOne(
          mark,
          isAudit,
          "audit poll request",
          22000,
        );
        await check(
          "initiator-visible",
          (await admin.autoRefreshOn()) && (await rows()).length === 20,
        );
        await check(
          "server-result",
          request.status === 200 && request.bearer === "same",
        );
        await check("audit-query", request.status === 200);
      });

      await operation(
        "admin.page.audit.pagination.change-page",
        async (check) => {
          const mark = session.mark();
          await admin.clickPaginationPage(2);
          const request = await waitOne(
            mark,
            (item) => isAudit(item) && item.search.page === "2",
            "audit page 2 request",
          );
          const expected = (
            await auditList(service, token, { page: 2, pageSize: 20 })
          ).items.map((item) => item.id);
          const keys = await until(async () => {
            const value = await rows();
            return JSON.stringify(value) === JSON.stringify(expected)
              ? value
              : false;
          }, "audit page 2 rows");
          await check(
            "initiator-visible",
            (await admin.activePage()) === "2" &&
              admin.search().page === "2" &&
              keys.length === expected.length,
          );
          await check(
            "server-result",
            request.status === 200 &&
              request.search.page === "2" &&
              request.bearer === "same",
          );
        },
      );

      await operation(
        "admin.page.audit.pagination.change-page-size",
        async (check) => {
          const mark = session.mark();
          await admin.choosePageSize("50 条/页");
          const request = await waitOne(
            mark,
            (item) => isAudit(item) && item.search.pageSize === "50",
            "audit page size request",
          );
          const page = Number(request.search.page ?? "1");
          const expected = (
            await auditList(service, token, { page, pageSize: 50 })
          ).items.map((item) => item.id);
          const keys = await until(async () => {
            const value = await rows();
            return JSON.stringify(value) === JSON.stringify(expected)
              ? value
              : false;
          }, "audit page size rows");
          await check(
            "initiator-visible",
            (await admin.pageSizeText()) === "50 条/页" &&
              (await admin.activePage()) === String(page) &&
              admin.search().pageSize === "50" &&
              keys.length === expected.length,
          );
          await check(
            "server-result",
            request.status === 200 &&
              request.search.pageSize === "50" &&
              request.bearer === "same",
          );
        },
      );
      await admin.choosePageSize("20 条/页");
      await until(
        async () =>
          (await admin.pageSizeText()) === "20 条/页" &&
          admin.search().pageSize === undefined,
        "audit page size reset",
      );
      await waitRows(20, "audit default page size rows");

      await operation("admin.page.audit.request-json.open", async (check) => {
        const table = await admin.auditTable();
        await table
          .locator(".ant-table-tbody tr.ant-table-row")
          .first()
          .locator("button.ant-btn")
          .filter({ hasText: "JSON" })
          .click();
        await until(
          () => admin.modalVisible("审计请求参数"),
          "audit request modal",
        );
        const text = await admin.modalTitle("审计请求参数").innerText();
        await check(
          "initiator-visible",
          text.includes("审计请求参数") && text.includes("{"),
        );
      });

      await operation("admin.page.audit.request-json.close", async (check) => {
        await admin.closeModal("审计请求参数");
        await check(
          "initiator-visible",
          !(await admin.modalVisible("审计请求参数")) &&
            (await rows()).length === 20,
        );
      });

      const textFilters: Array<{
        key: string;
        placeholder: string;
        param: string;
        value: string;
        rowCheck: (row: string[]) => boolean;
      }> = [
        {
          key: "actor",
          placeholder: "操作人",
          param: "actor",
          value: service.username,
          rowCheck: (row) => row[1]?.includes(service.username) === true,
        },
        {
          key: "action",
          placeholder: "动作",
          param: "action",
          value: "clear_room_video",
          rowCheck: (row) => row[2]?.includes("clear_room_video") === true,
        },
        {
          key: "target-id",
          placeholder: "目标 ID",
          param: "targetId",
          value: targetId,
          rowCheck: (row) => row[3]?.includes(targetId) === true,
        },
      ];
      for (const filter of textFilters) {
        await reloadAudit();
        await operation(
          "admin.page.audit.filter." + filter.key,
          async (check) => {
            const mark = session.mark();
            const input = await admin.fillFilter(
              filter.placeholder,
              filter.value,
            );
            await admin.submitFilters();
            const request = await waitOne(
              mark,
              (item) =>
                isAudit(item) && item.search[filter.param] === filter.value,
              "audit " + filter.key + " request",
            );
            await until(
              () => admin.search()[filter.param] === filter.value,
              "audit " + filter.key + " URL",
            );
            const expected = await auditList(service, token, {
              [filter.param]: filter.value,
              pageSize: 20,
              page: 1,
            });
            const table = await admin.auditTable();
            const texts: string[][] = await until(
              async () => {
                const value = await admin.rowTexts(table);
                return value.length === expected.items.length ? value : false;
              },
              "audit " + filter.key + " rows",
            );
            await check(
              "initiator-visible",
              admin.search()[filter.param] === filter.value &&
                (await input.inputValue()) === filter.value &&
                texts.length === expected.items.length &&
                texts.every((row) => filter.rowCheck(row)),
            );
            await check(
              "server-result",
              request.status === 200 &&
                request.search[filter.param] === filter.value &&
                request.bearer === "same",
            );
          },
        );
      }

      await reloadAudit();
      await operation("admin.page.audit.filter.target-type", async (check) => {
        const mark = session.mark();
        await admin.selectByCurrentText("全部目标类型", "房间");
        const request = await waitOne(
          mark,
          (item) => isAudit(item) && item.search.targetType === "room",
          "audit target type request",
        );
        await until(
          () => admin.search().targetType === "room",
          "audit target type URL",
        );
        const expected = await auditList(service, token, {
          targetType: "room",
          pageSize: 20,
          page: 1,
        });
        const table = await admin.auditTable();
        const texts: string[][] = await until(async () => {
          const value = await admin.rowTexts(table);
          return value.length === expected.items.length ? value : false;
        }, "audit target type rows");
        await check(
          "initiator-visible",
          admin.search().targetType === "room" &&
            (await admin.selectText("房间")).includes("房间") &&
            texts.length === expected.items.length &&
            texts.every((row) => row[3]?.includes("房间") === true),
        );
        await check(
          "server-result",
          request.status === 200 &&
            request.search.targetType === "room" &&
            request.bearer === "same",
        );
      });

      await reloadAudit();
      await operation("admin.page.audit.filter.result", async (check) => {
        const mark = session.mark();
        await admin.selectByCurrentText("全部结果", "成功");
        const request = await waitOne(
          mark,
          (item) => isAudit(item) && item.search.result === "ok",
          "audit result request",
        );
        await until(() => admin.search().result === "ok", "audit result URL");
        const expected = await auditList(service, token, {
          result: "ok",
          pageSize: 20,
          page: 1,
        });
        const table = await admin.auditTable();
        const texts: string[][] = await until(async () => {
          const value = await admin.rowTexts(table);
          return value.length === expected.items.length ? value : false;
        }, "audit result rows");
        await check(
          "initiator-visible",
          admin.search().result === "ok" &&
            (await admin.selectText("成功")).includes("成功") &&
            texts.length === expected.items.length &&
            texts.every((row) => row[4]?.includes("成功") === true),
        );
        await check(
          "server-result",
          request.status === 200 &&
            request.search.result === "ok" &&
            request.bearer === "same",
        );
      });

      await reloadAudit();
      await operation("admin.page.audit.filter.time-range", async (check) => {
        const mark = session.mark();
        rangeFrom = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
        rangeTo = Math.floor((Date.now() + 3_600_000) / 1000) * 1000;
        const fromText = pickerFormat(rangeFrom);
        const toText = pickerFormat(rangeTo);
        await admin.setRangeText(fromText, toText);
        const request = await waitOne(
          mark,
          (item) =>
            isAudit(item) &&
            item.search.from === String(rangeFrom) &&
            item.search.to === String(rangeTo),
          "audit time range request",
        );
        const expected = await auditList(service, token, {
          from: rangeFrom,
          to: rangeTo,
          pageSize: 20,
          page: 1,
        });
        await waitRows(expected.items.length, "audit time range rows");
        const values = await admin.rangeValues();
        await check(
          "initiator-visible",
          admin.search().from === String(rangeFrom) &&
            admin.search().to === String(rangeTo) &&
            values[0] === fromText &&
            values[1] === toText,
        );
        await check(
          "server-result",
          request.status === 200 &&
            request.search.from === String(rangeFrom) &&
            request.search.to === String(rangeTo) &&
            request.bearer === "same",
        );
      });

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F041" &&
              item.operationKey.startsWith("admin.page.audit."),
          )
          .map((item) => item.operationKey),
      );
    } finally {
      await ops.save();
      await output.json("admin", {
        requests: session.requests,
        tokenCaptured: session.token.length > 0,
        auditSeed: { targetId, records: 26 },
      });
      await output.json("server", { events: await service.collectEvents() });
      if (!session.page.isClosed()) await output.capture(session.page, "admin");
    }
  },
};
