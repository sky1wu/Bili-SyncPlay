import { setTimeout as delay } from "node:timers/promises";
import { createInMemoryRoomStore } from "../../../server/src/room-store.js";
import { until } from "../../../bench/spike/runtime.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import {
  SEED_SERVER_OPTIONS,
  eventList,
  seedRooms,
  type Clock,
} from "./admin-fixtures.js";
import { ADMIN_REFRESH_MS, AdminPage } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";
import { SEED_ORIGIN } from "./seed.js";

const isEvents = (request: AdminRequest) =>
  request.method === "GET" && request.path === "/api/admin/events";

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

const resultLabels: Record<string, string> = {
  ok: "成功",
  rejected: "已拒绝",
  error: "错误",
};

export const adminEvents: Scenario = {
  id: "admin-events",
  sensitive: true,
  async execute(run, output, metadata) {
    const clock: Clock = { now: Date.now() };
    const start = Math.floor(Date.now() / 1000) * 1000;
    const now = () => clock.now;
    const store = createInMemoryRoomStore({ now });
    const systemEvent = "announcement_poll_failed";
    let failNextPoll = false;
    const service = await prepareAdminServer(run, output, {
      now,
      roomStore: {
        ...store,
        async getAnnouncement(caller) {
          if (failNextPoll && caller === "maintenance_pass") {
            failNextPoll = false;
            throw Error("Simulated announcement poll failure");
          }
          return store.getAnnouncement(caller);
        },
      },
      sessionTtlMs: 3_600_000,
      announcementPollIntervalMs: 300,
      ...SEED_SERVER_OPTIONS,
    });
    await service.start([SEED_ORIGIN]);
    const seeded = await seedRooms(service, clock, start);
    run.defer(() => seeded.close());
    const samplePage = await eventList(service, seeded.token, {
      pageSize: 100,
    });
    const collected = [...samplePage.items];
    for (
      let page = 2;
      collected.length < samplePage.total && page <= 4;
      page++
    ) {
      const next = await eventList(service, seeded.token, {
        pageSize: 100,
        page,
      });
      collected.push(...next.items);
    }
    const sample =
      collected.find(
        (item) =>
          item.roomCode &&
          item.sessionId &&
          item.remoteAddress &&
          item.origin &&
          item.result,
      ) ?? collected[0];
    if (!sample) throw Error("Seeded event store is empty");
    const eventName = "room_created";
    const roomCode = sample.roomCode ?? seeded.active[0]!.code;
    const sessionId = sample.sessionId ?? "";
    const remoteAddress = sample.remoteAddress ?? "127.0.0.1";
    const origin = sample.origin ?? SEED_ORIGIN;
    const result = sample.result ?? "ok";

    const session = await launchAdminSession(run, output, service, metadata);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-events");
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
    const rows = async () => admin.rowKeys(await admin.eventsTable());
    const waitRows = async (count: number, label: string) =>
      until(async () => {
        const keys = await rows();
        return keys.length === count ? keys : false;
      }, label);
    const reloadEvents = async () => {
      // Setup-only reset between independent filter operations: a full
      // navigation clears drafts, URL filters and the query cache.
      await admin.page.goto(service.adminUrl + "events", {
        waitUntil: "domcontentloaded",
      });
      await admin.waitPath("/admin-next/events");
      await admin.waitNav("events");
      await waitRows(20, "events default rows");
    };
    let rangeFrom = 0;
    let rangeTo = 0;

    try {
      await admin.openAdmin();
      await admin.login(service.username, service.password);

      await operation("admin.page.events.load", async (check) => {
        const mark = session.mark();
        await admin.clickMenu("events");
        const request = await waitOne(mark, isEvents, "events load request");
        await admin.waitNav("events");
        const keys = await waitRows(20, "events loaded rows");
        const total = await admin.page
          .locator(".ant-pagination-total-text")
          .innerText();
        await check(
          "initiator-visible",
          keys.length === 20 &&
            total.startsWith("共 ") &&
            (await admin.page.getByPlaceholder("事件名").isVisible()),
        );
        await check(
          "server-result",
          request.status === 200 && request.bearer === "same",
        );
        await check(
          "events-query",
          request.method === "GET" &&
            request.path === "/api/admin/events" &&
            request.status === 200,
        );
      });

      await operation("admin.page.events.refresh", async (check) => {
        const mark = session.mark();
        await admin.refreshButton().click();
        const request = await waitOne(mark, isEvents, "events refresh request");
        await waitRows(20, "events refresh rows");
        await check(
          "initiator-visible",
          (await admin.isVisible("运行事件")) &&
            (await admin.page.getByPlaceholder("事件名").isVisible()),
        );
        await check("server-result", request.status === 200);
        await check("events-query", request.status === 200);
      });

      await operation("admin.page.events.error-retry", async (check) => {
        const mark = session.mark();
        session.failNext("/api/admin/events", 2, { status: 503 });
        await admin.refreshButton().click();
        await admin.errorAlert("运行事件加载失败");
        const failures: AdminRequest[] = await until(() => {
          const value = settled(mark, isEvents).filter(
            (item) => item.status === 503,
          );
          return value.length >= 2 ? value : false;
        }, "two failed events attempts");
        await check(
          "initiator-visible",
          (await admin.errorAlert("运行事件加载失败")) &&
            (await admin.retryButton().isVisible()),
        );
        await admin.retryAfterError("运行事件加载失败");
        const success = await until(
          () => settled(mark, isEvents).find((item) => item.status === 200),
          "events retry success",
        );
        await alertGone("运行事件加载失败");
        await waitRows(20, "events restored rows");
        await check(
          "server-result",
          failures.length === 2 &&
            failures.every((item) => item.status === 503) &&
            success.status === 200,
        );
        await check("events-query", success.status === 200);
      });

      await operation(
        "admin.page.events.auto-refresh.disable",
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
              (await admin.page.getByPlaceholder("事件名").isVisible()),
          );
          await check(
            "stability-window",
            elapsed >= requiredWindow && !(await admin.autoRefreshOn()),
          );
          await check(
            "events-query",
            session.started(mark, isEvents).length === 0 &&
              (await rows()).length === 20,
          );
        },
      );

      await operation(
        "admin.page.events.auto-refresh.enable",
        async (check) => {
          const mark = session.mark();
          await admin.page.locator(".ant-switch").first().click();
          await admin.waitAutoRefresh(true);
          const request = await waitOne(
            mark,
            isEvents,
            "events poll request",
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
          await check("events-query", request.status === 200);
        },
      );

      await operation(
        "admin.page.events.pagination.change-page",
        async (check) => {
          const mark = session.mark();
          await admin.clickPaginationPage(2);
          const request = await waitOne(
            mark,
            (item) => isEvents(item) && item.search.page === "2",
            "events page 2 request",
          );
          const expected = (
            await eventList(service, seeded.token, {
              page: 2,
              pageSize: 20,
            })
          ).items.map((item) => item.id);
          const keys = await until(async () => {
            const value = await rows();
            return JSON.stringify(value) === JSON.stringify(expected)
              ? value
              : false;
          }, "events page 2 rows");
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
        "admin.page.events.pagination.change-page-size",
        async (check) => {
          const mark = session.mark();
          await admin.choosePageSize("50 条/页");
          const request = await waitOne(
            mark,
            (item) => isEvents(item) && item.search.pageSize === "50",
            "events page size request",
          );
          const page = Number(request.search.page ?? "1");
          const expected = (
            await eventList(service, seeded.token, {
              page,
              pageSize: 50,
            })
          ).items.map((item) => item.id);
          const keys = await until(async () => {
            const value = await rows();
            return JSON.stringify(value) === JSON.stringify(expected)
              ? value
              : false;
          }, "events page size rows");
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
      // Restore the default page size for the remaining single-page checks.
      await admin.choosePageSize("20 条/页");
      await until(
        async () =>
          (await admin.pageSizeText()) === "20 条/页" &&
          admin.search().pageSize === undefined,
        "events page size reset",
      );
      await waitRows(20, "events default page size rows");

      await operation("admin.page.events.detail.open", async (check) => {
        const table = await admin.eventsTable();
        await table
          .locator(".ant-table-tbody tr.ant-table-row")
          .first()
          .locator("button.ant-btn")
          .filter({ hasText: "JSON" })
          .click();
        await until(() => admin.modalVisible("事件详情"), "event detail modal");
        const text = await admin.modalTitle("事件详情").innerText();
        await check(
          "initiator-visible",
          text.includes("事件详情") && text.includes("{"),
        );
      });

      await operation("admin.page.events.detail.close", async (check) => {
        await admin.closeModal("事件详情");
        await check(
          "initiator-visible",
          !(await admin.modalVisible("事件详情")) &&
            (await rows()).length === 20,
        );
      });

      const textFilters: Array<{
        key: string;
        placeholder: string;
        param: string;
        value: string;
        rowCheck?: (row: string[]) => boolean;
      }> = [
        {
          key: "event",
          placeholder: "事件名",
          param: "event",
          value: eventName,
          rowCheck: (row) => row[1]?.includes(eventName) === true,
        },
        {
          key: "room-code",
          placeholder: "房间号",
          param: "roomCode",
          value: roomCode,
          rowCheck: (row) => row[2]?.includes(roomCode) === true,
        },
        {
          key: "session-id",
          placeholder: "会话 ID",
          param: "sessionId",
          value: sessionId,
        },
        {
          key: "remote-address",
          placeholder: "远端地址",
          param: "remoteAddress",
          value: remoteAddress,
          rowCheck: (row) => row[3]?.includes(remoteAddress) === true,
        },
        {
          key: "origin",
          placeholder: "来源",
          param: "origin",
          value: origin,
          rowCheck: (row) => row[3]?.includes(origin) === true,
        },
        {
          key: "result",
          placeholder: "结果",
          param: "result",
          value: result,
          rowCheck: (row) =>
            row[4]?.includes(resultLabels[result] ?? result) === true,
        },
      ];
      for (const filter of textFilters) {
        if (!filter.value) continue;
        await reloadEvents();
        await operation(
          "admin.page.events.filter." + filter.key,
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
                isEvents(item) && item.search[filter.param] === filter.value,
              "events " + filter.key + " request",
            );
            await until(
              () => admin.search()[filter.param] === filter.value,
              "events " + filter.key + " URL",
            );
            const expected = await eventList(service, seeded.token, {
              [filter.param]: filter.value,
              pageSize: 20,
              page: 1,
            });
            const table = await admin.eventsTable();
            const texts = await admin.waitForResultRows(
              table,
              expected.items,
              "events " + filter.key + " rows",
            );
            const rowsMatch = filter.rowCheck
              ? texts.every((row) => filter.rowCheck!(row))
              : texts.length === expected.items.length;
            await check(
              "initiator-visible",
              admin.search()[filter.param] === filter.value &&
                (await input.inputValue()) === filter.value &&
                texts.length === expected.items.length &&
                rowsMatch,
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

      await reloadEvents();
      await operation("admin.page.events.filter.time-range", async (check) => {
        const mark = session.mark();
        rangeFrom = clock.now - 3_600_000;
        rangeTo = clock.now + 3_600_000;
        const fromText = pickerFormat(rangeFrom);
        const toText = pickerFormat(rangeTo);
        await admin.setRangeText(fromText, toText);
        const request = await waitOne(
          mark,
          (item) =>
            isEvents(item) &&
            item.search.from === String(rangeFrom) &&
            item.search.to === String(rangeTo),
          "events time range request",
        );
        const expected = await eventList(service, seeded.token, {
          from: rangeFrom,
          to: rangeTo,
          pageSize: 20,
          page: 1,
        });
        await admin.waitForResultRows(
          await admin.eventsTable(),
          expected.items,
          "events time range rows",
        );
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

      // Successful polls and bus messages are never stored. Fail one poll
      // and wait for its record before testing both sides of the visibility filter.
      failNextPoll = true;
      await until(async () => {
        const events = await eventList(service, seeded.token, {
          event: systemEvent,
          includeSystem: true,
          from: rangeFrom,
          to: rangeTo,
        });
        return events.total > 0;
      }, "seed hidden system event");
      const systemSetupMark = session.mark();
      await admin.fillFilter("事件名", systemEvent);
      await admin.submitFilters();
      await waitOne(
        systemSetupMark,
        (item) => isEvents(item) && item.search.event === systemEvent,
        "system event name setup",
      );
      await until(
        () => admin.search().event === systemEvent,
        "system event name URL",
      );
      await waitRows(0, "system events hidden by default");
      await operation(
        "admin.page.events.filter.include-system",
        async (check) => {
          const mark = session.mark();
          await admin.checkboxWrapper("含系统事件").click();
          const request = await waitOne(
            mark,
            (item) => isEvents(item) && item.search.includeSystem === "true",
            "include system events request",
          );
          const expected = await eventList(service, seeded.token, {
            event: systemEvent,
            includeSystem: true,
            from: rangeFrom,
            to: rangeTo,
            pageSize: 20,
            page: 1,
          });
          const table = await admin.eventsTable();
          const texts = await admin.waitForResultRows(
            table,
            expected.items,
            "system events rows",
          );
          await check(
            "initiator-visible",
            admin.search().includeSystem === "true" &&
              (await admin.checkboxChecked("含系统事件")) &&
              texts.length === expected.items.length &&
              texts.some((row) => row[1]?.includes(systemEvent)),
          );
          await check(
            "server-result",
            request.status === 200 &&
              request.search.event === systemEvent &&
              request.search.includeSystem === "true" &&
              request.bearer === "same",
          );
        },
      );

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F041" &&
              item.operationKey.startsWith("admin.page.events."),
          )
          .map((item) => item.operationKey),
      );
    } finally {
      await ops.save();
      await output.json("admin", {
        requests: session.requests,
        tokenCaptured: session.token.length > 0,
        sample: {
          eventName,
          roomCode,
          sessionId,
          remoteAddress,
          origin,
          result,
        },
      });
      await service.saveEvents();
      if (!session.page.isClosed()) await output.capture(session.page, "admin");
    }
  },
};
