import { setTimeout as delay } from "node:timers/promises";
import { until } from "../../../bench/spike/runtime.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import {
  SEED_SERVER_OPTIONS,
  expectedRoomOrder,
  seedRooms,
  type Clock,
} from "./admin-fixtures.js";
import { ADMIN_REFRESH_MS, AdminPage, spaced } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";
import { SEED_ORIGIN } from "./seed.js";

const isList = (request: AdminRequest) =>
  request.method === "GET" && request.path === "/api/admin/rooms";
const isDetail = (request: AdminRequest) =>
  request.method === "GET" && /^\/api\/admin\/rooms\/[^/]+$/.test(request.path);

const sortTargets = [
  {
    key: "created-at",
    sortBy: "createdAt",
    title: "创建时间",
    other: "最近活跃",
  },
  {
    key: "last-active-at",
    sortBy: "lastActiveAt",
    title: "最近活跃",
    other: "创建时间",
  },
  {
    key: "member-count",
    sortBy: "memberCount",
    title: "状态",
    other: "创建时间",
  },
] as const;

export const adminRooms: Scenario = {
  id: "admin-rooms",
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
    const session = await launchAdminSession(run, output, service, metadata);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-rooms");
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
    const effectiveSort = (): {
      sortBy: "createdAt" | "lastActiveAt" | "memberCount";
      sortOrder: "asc" | "desc";
    } => {
      const search = admin.search();
      return {
        sortBy:
          search.sortBy === "createdAt" || search.sortBy === "memberCount"
            ? search.sortBy
            : "lastActiveAt",
        sortOrder: search.sortOrder === "asc" ? "asc" : "desc",
      };
    };
    // Expected order comes from independent fixture metadata, never the API
    // being tested.
    const expectedRows = (query: {
      sortBy: "createdAt" | "lastActiveAt" | "memberCount";
      sortOrder: "asc" | "desc";
      page?: number;
      pageSize?: number;
      includeExpired?: boolean;
    }) => expectedRoomOrder([...seeded.rooms, seeded.expired], query);
    const waitRowKeys = async (expected: string[], label: string) =>
      until(async () => {
        const keys = await admin.rowKeys(await admin.roomsTable());
        return JSON.stringify(keys) === JSON.stringify(expected) ? keys : false;
      }, label);
    const sortOnce = async (
      mark: number,
      title: string,
      sortBy: string,
      sortOrder: string,
    ) => {
      const before = settled(mark, isList).length;
      await admin.clickRoomsSort(title);
      return until(
        () =>
          settled(mark, isList)
            .slice(before)
            .find(
              (item) =>
                item.search.sortBy === sortBy &&
                item.search.sortOrder === sortOrder,
            ),
        "sort request " + sortBy + " " + sortOrder,
        8000,
      );
    };
    let detailCode = "";
    try {
      await admin.openAdmin();
      await admin.login(service.username, service.password);

      await operation("admin.page.rooms.load", async (check) => {
        const mark = session.mark();
        await admin.clickMenu("rooms");
        const listRequest = await waitOne(
          mark,
          isList,
          "rooms list load request",
        );
        await admin.waitNav("rooms");
        const table = await admin.roomsTable();
        detailCode = (await admin.rowKeys(table))[0] ?? "";
        await admin.clickRoomDetail(0);
        const detailRequest = await waitOne(
          mark,
          isDetail,
          "room detail load request",
        );
        await admin.waitDrawer(true);
        const drawerTitle = await admin.page
          .locator(".ant-drawer-title")
          .innerText();
        const rows = await admin.rowTexts(table);
        await check(
          "initiator-visible",
          admin.path() === "/admin-next/rooms/" + detailCode &&
            drawerTitle.includes(detailCode) &&
            rows.length === 20 &&
            (await admin.title()) === "房间管理",
        );
        await check(
          "server-result",
          listRequest.status === 200 &&
            detailRequest.status === 200 &&
            detailRequest.bearer === "same",
        );
        await check(
          "rooms-query",
          listRequest.method === "GET" &&
            listRequest.path === "/api/admin/rooms" &&
            listRequest.status === 200,
        );
        await check(
          "detail-query",
          detailRequest.status === 200 &&
            detailRequest.path === "/api/admin/rooms/" + detailCode,
        );
      });

      await operation("admin.page.rooms.refresh", async (check) => {
        const mark = session.mark();
        await admin.activate(admin.refreshButton());
        const listRequest = await waitOne(
          mark,
          isList,
          "rooms refresh list request",
        );
        const detailRequest = await waitOne(
          mark,
          isDetail,
          "rooms refresh detail request",
        );
        await until(
          async () =>
            (await admin.page
              .locator(".ant-pagination-total-text")
              .innerText()) === "共 23 个房间",
          "refreshed room total",
        );
        await check(
          "initiator-visible",
          (await admin.drawerVisible()) &&
            (await admin.title()) === "房间管理" &&
            (await admin.page.locator(".ant-drawer-title").innerText()) ===
              "房间 " + detailCode &&
            (await admin.isVisible("共 23 个房间")),
        );
        await check(
          "server-result",
          listRequest.status === 200 && detailRequest.status === 200,
        );
        await check("rooms-query", listRequest.status === 200);
        await check(
          "detail-query",
          detailRequest.status === 200 &&
            detailRequest.path === "/api/admin/rooms/" + detailCode,
        );
      });

      await operation("admin.page.rooms.error-retry", async (check) => {
        const mark = session.mark();
        session.failNext("/api/admin/rooms", 2, { status: 503 });
        await admin.activate(admin.refreshButton());
        await admin.errorAlert("房间列表加载失败");
        const failures: AdminRequest[] = await until(() => {
          const rows = settled(mark, isList).filter(
            (item) => item.status === 503,
          );
          return rows.length >= 2 ? rows : false;
        }, "two failed list attempts");
        await check(
          "initiator-visible",
          (await admin.errorAlert("房间列表加载失败")) &&
            (await admin.drawerVisible()) &&
            (await admin.page.locator(".ant-drawer-title").innerText()) ===
              "房间 " + detailCode,
        );
        const detailBefore = settled(mark, isDetail).filter(
          (item) => item.status === 200,
        ).length;
        const alert = admin.page
          .locator(".ant-alert")
          .filter({ hasText: "房间列表加载失败" });
        await admin.activate(
          alert.locator("button.ant-btn").filter({ hasText: spaced("重试") }),
        );
        const success = await until(
          () => settled(mark, isList).find((item) => item.status === 200),
          "rooms retry success",
        );
        const freshDetail = await until(
          () =>
            settled(mark, isDetail).filter((item) => item.status === 200)[
              detailBefore
            ],
          "rooms detail retry success",
        );
        await until(
          async () =>
            (await admin.page
              .locator(".ant-alert")
              .filter({ hasText: "房间列表加载失败" })
              .count()) === 0 &&
            (await admin.rowKeys(await admin.roomsTable())).length === 20,
          "rooms list restored after retry",
        );
        await check(
          "server-result",
          failures.length === 2 &&
            failures.every((item) => item.status === 503) &&
            success.status === 200 &&
            freshDetail.status === 200,
        );
        await check(
          "rooms-query",
          success.status === 200 && success.path === "/api/admin/rooms",
        );
        await check(
          "detail-query",
          freshDetail.status === 200 &&
            freshDetail.path === "/api/admin/rooms/" + detailCode,
        );
      });

      await operation(
        "admin.page.rooms.auto-refresh.disable",
        async (check) => {
          const mark = session.mark();
          await admin.waitAutoRefresh(true);
          await admin.activate(admin.page.locator(".ant-switch").first());
          await admin.waitAutoRefresh(false);
          const switchedAt = performance.now();
          const requiredWindow = ADMIN_REFRESH_MS + 1500;
          await delay(requiredWindow + 100);
          const elapsed = performance.now() - switchedAt;
          const uiOff =
            !(await admin.autoRefreshOn()) &&
            (await admin.drawerVisible()) &&
            (await admin.rowKeys(await admin.roomsTable())).length === 20;
          await check("initiator-visible", uiOff);
          await check(
            "stability-window",
            elapsed >= requiredWindow && !(await admin.autoRefreshOn()),
          );
          await check(
            "rooms-query",
            session.started(mark, isList).length === 0 &&
              (await admin.rowKeys(await admin.roomsTable())).length === 20,
          );
          await check(
            "detail-query",
            session.started(mark, isDetail).length === 0 &&
              (await admin.page.locator(".ant-drawer-title").innerText()) ===
                "房间 " + detailCode,
          );
        },
      );

      await operation("admin.page.rooms.auto-refresh.enable", async (check) => {
        const mark = session.mark();
        await admin.activate(admin.page.locator(".ant-switch").first());
        await admin.waitAutoRefresh(true);
        const [listRequest, detailRequest] = await Promise.all([
          waitOne(mark, isList, "rooms auto refresh list", 22000),
          waitOne(mark, isDetail, "rooms auto refresh detail", 22000),
        ]);
        const uiOn =
          (await admin.autoRefreshOn()) &&
          (await admin.drawerVisible()) &&
          (await admin.page.locator(".ant-drawer-title").innerText()) ===
            "房间 " + detailCode;
        await check("initiator-visible", uiOn);
        await check(
          "server-result",
          listRequest.status === 200 &&
            detailRequest.status === 200 &&
            listRequest.bearer === "same" &&
            detailRequest.bearer === "same",
        );
        await check("rooms-query", listRequest.status === 200);
        await check(
          "detail-query",
          detailRequest.status === 200 &&
            detailRequest.path === "/api/admin/rooms/" + detailCode,
        );
      });

      await operation("admin.page.rooms.detail.close", async (check) => {
        await admin.clickDrawerClose();
        await admin.waitDrawer(false);
        await admin.waitPath("/admin-next/rooms");
        await check(
          "initiator-visible",
          !(await admin.drawerVisible()) &&
            admin.path() === "/admin-next/rooms" &&
            (await admin.title()) === "房间管理" &&
            (await admin.rowKeys(await admin.roomsTable())).length === 20,
        );
      });

      await operation("admin.page.rooms.filter.keyword", async (check) => {
        const target = seeded.active[0]!;
        const mark = session.mark();
        await admin.roomsKeyword(target.code);
        const request = await waitOne(
          mark,
          (item) => isList(item) && item.search.keyword === target.code,
          "rooms keyword query",
        );
        const keys = await until(async () => {
          const value = await admin.rowKeys(await admin.roomsTable());
          return value.length === 1 && value[0] === target.code ? value : false;
        }, "keyword filtered rows");
        const input = admin.page.getByPlaceholder(
          "房间号 / 成员 / 视频标题 / URL，空格分隔多关键字",
        );
        await check(
          "initiator-visible",
          admin.search().keyword === target.code &&
            (await input.inputValue()) === target.code &&
            keys.length === 1,
        );
        await check(
          "server-result",
          request.status === 200 &&
            request.search.keyword === target.code &&
            request.bearer === "same",
        );
      });
      await admin.roomsKeyword("");
      await until(
        async () =>
          admin.search().keyword === undefined &&
          (await admin.rowKeys(await admin.roomsTable())).length === 20,
        "keyword reset",
      );

      await operation("admin.page.rooms.filter.status", async (check) => {
        const mark = session.mark();
        await admin.roomsStatus("空闲");
        const request = await waitOne(
          mark,
          (item) => isList(item) && item.search.status === "idle",
          "rooms status query",
        );
        const rows = await until(async () => {
          const value = await admin.rowTexts(await admin.roomsTable());
          return value.length === seeded.idle.length &&
            value.every((row) => row[2]?.includes("空闲"))
            ? value
            : false;
        }, "idle rows");
        await check(
          "initiator-visible",
          admin.search().status === "idle" &&
            (await admin.page
              .locator(".ant-segmented-item-selected")
              .innerText()) === "空闲" &&
            rows.length === seeded.idle.length,
        );
        await check(
          "server-result",
          request.status === 200 &&
            request.search.status === "idle" &&
            request.bearer === "same",
        );
      });
      await admin.roomsStatus("全部");
      await until(
        async () =>
          admin.search().status === undefined &&
          (await admin.page
            .locator(".ant-segmented-item-selected")
            .innerText()) === "全部",
        "status reset",
      );

      // Put the oldest room on the first page so the expired row is visible.
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = effectiveSort();
        if (current.sortBy === "createdAt" && current.sortOrder === "asc")
          break;
        if (current.sortBy !== "createdAt") {
          const mark = session.mark();
          await admin.clickRoomsSort("创建时间");
          await waitOne(
            mark,
            (item) =>
              isList(item) &&
              item.search.sortBy === "createdAt" &&
              item.search.sortOrder === "asc",
            "created sort setup",
          );
        } else {
          const mark = session.mark();
          await admin.clickRoomsSort("最近活跃");
          await waitOne(mark, isList, "sort leave setup");
        }
      }
      await operation(
        "admin.page.rooms.filter.include-expired",
        async (check) => {
          const mark = session.mark();
          await admin.roomsIncludeExpired();
          const request = await waitOne(
            mark,
            (item) => isList(item) && item.search.includeExpired === "true",
            "include expired query",
          );
          const rows = await until(async () => {
            const value = await admin.rowTexts(await admin.roomsTable());
            return value.length === 20 &&
              value[0]?.[1]?.startsWith(seeded.expired.code)
              ? value
              : false;
          }, "expired row visible");
          await check(
            "initiator-visible",
            admin.search().includeExpired === "true" &&
              (await admin.roomsIncludeExpiredChecked()) &&
              rows[0]?.[1]?.includes(seeded.expired.code) === true &&
              rows[0]?.[2]?.includes("已过期") === true,
          );
          await check(
            "server-result",
            request.status === 200 &&
              request.search.includeExpired === "true" &&
              request.bearer === "same",
          );
        },
      );
      await admin.roomsIncludeExpired();
      await until(
        async () =>
          admin.search().includeExpired === undefined &&
          !(await admin.roomsIncludeExpiredChecked()),
        "include expired reset",
      );

      for (const target of sortTargets) {
        for (const order of ["asc", "desc"] as const) {
          // Move off the target column, then reload so the page's short
          // staleTime cannot serve a cached target state without a request.
          for (let attempt = 0; attempt < 3; attempt++) {
            if (effectiveSort().sortBy !== target.sortBy) break;
            await admin.clickRoomsSort(target.other);
            await until(
              () => effectiveSort().sortBy !== target.sortBy,
              "leave target sort column",
            );
          }
          const reloadMark = session.mark();
          await admin.page.reload({ waitUntil: "domcontentloaded" });
          await waitOne(reloadMark, isList, "rooms reload before sort");
          await admin.waitPath("/admin-next/rooms");
          await until(async () => {
            try {
              return (await admin.rowKeys(await admin.roomsTable())).length > 0;
            } catch {
              return false;
            }
          }, "rooms table after reload");
          await operation(
            "admin.page.rooms.sort." + target.key + "." + order,
            async (check) => {
              const mark = session.mark();
              if (order === "asc") {
                await sortOnce(mark, target.title, target.sortBy, "asc");
              } else {
                await sortOnce(mark, target.title, target.sortBy, "asc");
                await sortOnce(mark, target.title, target.sortBy, "desc");
              }
              const final = await until(
                () =>
                  settled(mark, isList)
                    .filter(
                      (item) =>
                        item.search.sortBy === target.sortBy &&
                        item.search.sortOrder === order,
                    )
                    .at(-1),
                "final sort response",
              );
              const expected = await expectedRows({
                sortBy: target.sortBy,
                sortOrder: order,
              });
              const actual = await waitRowKeys(
                expected,
                "rows for " + target.key + " " + order,
              );
              const current = effectiveSort();
              const indicator = await admin.roomsSortIndicator(target.title);
              const uiSorted =
                current.sortBy === target.sortBy &&
                current.sortOrder === order &&
                indicator.cls.includes("ant-table-column-sort") &&
                indicator.aria ===
                  (order === "asc" ? "ascending" : "descending");
              await check(
                "initiator-visible",
                uiSorted && actual.length === expected.length,
              );
              await check(
                "server-result",
                final.status === 200 &&
                  final.bearer === "same" &&
                  final.search.sortBy === target.sortBy &&
                  final.search.sortOrder === order,
              );
              await check(
                "sort-by",
                final.search.sortBy === target.sortBy && final.status === 200,
              );
              await check(
                "sort-order",
                final.search.sortOrder === order && final.status === 200,
              );
              await check(
                "row-order",
                JSON.stringify(actual) === JSON.stringify(expected) &&
                  JSON.stringify(expected) !==
                    JSON.stringify(
                      await expectedRows({
                        sortBy: target.sortBy,
                        sortOrder: order === "asc" ? "desc" : "asc",
                      }),
                    ),
              );
            },
          );
        }
      }

      await operation(
        "admin.page.rooms.pagination.change-page",
        async (check) => {
          const mark = session.mark();
          await admin.clickPaginationPage(2);
          const request = await waitOne(
            mark,
            (item) => isList(item) && item.search.page === "2",
            "rooms page 2 request",
          );
          const current = effectiveSort();
          const expected = await expectedRows({
            ...current,
            page: 2,
            pageSize: 20,
          });
          const actual = await waitRowKeys(expected, "rooms page 2 rows");
          await check(
            "initiator-visible",
            (await admin.activePage()) === "2" &&
              admin.search().page === "2" &&
              actual.length === expected.length,
          );
          await check(
            "server-result",
            request.status === 200 &&
              request.search.page === "2" &&
              request.search.pageSize === "20" &&
              request.bearer === "same",
          );
        },
      );

      await operation(
        "admin.page.rooms.pagination.change-page-size",
        async (check) => {
          const mark = session.mark();
          await admin.choosePageSize("50 条/页");
          const request = await waitOne(
            mark,
            (item) => isList(item) && item.search.pageSize === "50",
            "rooms page size request",
          );
          const current = effectiveSort();
          const expected = await expectedRows({
            ...current,
            page: 1,
            pageSize: 50,
          });
          const actual = await waitRowKeys(expected, "rooms page size rows");
          await check(
            "initiator-visible",
            (await admin.pageSizeText()) === "50 条/页" &&
              (await admin.activePage()) === "1" &&
              actual.length === expected.length,
          );
          await check(
            "server-result",
            request.status === 200 &&
              request.search.pageSize === "50" &&
              request.bearer === "same",
          );
        },
      );

      await operation("admin.page.rooms.selection.select", async (check) => {
        const table = await admin.roomsTable();
        await table
          .locator(".ant-table-tbody tr.ant-table-row")
          .first()
          .locator(".ant-checkbox-wrapper")
          .click();
        await admin.visible("已选 1 个房间");
        const card = admin.page.locator(".rooms-filter-card");
        const text = await card.innerText();
        const batchBar = await card
          .locator("button.ant-btn")
          .filter({ hasText: "批量关闭" })
          .isVisible();
        const batchExpire = await card
          .locator("button.ant-btn")
          .filter({ hasText: "批量过期" })
          .isVisible();
        await check("initiator-visible", text.includes("已选 1 个房间"));
        await check("selected-count", text.includes("已选 1 个房间"));
        await check("batch-bar", batchBar && batchExpire);
      });

      await operation("admin.page.rooms.selection.clear", async (check) => {
        const card = admin.page.locator(".rooms-filter-card");
        await card
          .locator("button.ant-btn")
          .filter({ hasText: "取消选择" })
          .click();
        await until(async () => {
          const text = await card.innerText();
          return !/已选\s*\d+\s*个房间/.test(text);
        }, "selection cleared");
        const text = await card.innerText();
        const batchButtons = await card
          .locator("button.ant-btn")
          .filter({ hasText: /批量关闭|批量过期/ })
          .count();
        const checked = await (
          await admin.roomsTable()
        )
          .locator(".ant-table-tbody tr.ant-table-row input:checked")
          .count();
        await check(
          "initiator-visible",
          !/已选\s*\d+\s*个房间/.test(text) && checked === 0,
        );
        await check(
          "selected-count",
          !/已选\s*\d+\s*个房间/.test(text) && checked === 0,
        );
        await check("batch-bar", batchButtons === 0);
      });

      await operation("admin.page.rooms.detail.open", async (check) => {
        const table = await admin.roomsTable();
        const code = (await admin.rowKeys(table))[0] ?? "";
        const mark = session.mark();
        await admin.clickRoomDetail(0);
        const request = await waitOne(
          mark,
          isDetail,
          "room detail open request",
        );
        await admin.waitDrawer(true);
        const title = await admin.page.locator(".ant-drawer-title").innerText();
        const body = await admin.page.locator(".ant-drawer-body").innerText();
        await check(
          "initiator-visible",
          (await admin.drawerVisible()) &&
            admin.path() === "/admin-next/rooms/" + code &&
            title === "房间 " + code &&
            body.includes("在线成员（") &&
            body.includes("最近事件（"),
        );
        await check(
          "server-result",
          request.status === 200 &&
            request.path === "/api/admin/rooms/" + code &&
            request.bearer === "same",
        );
      });

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F041" &&
              item.operationKey.startsWith("admin.page.rooms."),
          )
          .map((item) => item.operationKey),
      );
    } finally {
      await ops.save();
      await output.json("admin", {
        requests: session.requests,
        tokenCaptured: session.token.length > 0,
        seededRooms: seeded.rooms.map((room) => ({
          code: room.code,
          displayName: room.displayName,
          memberCount: room.memberCount,
          createdAt: room.createdAt,
          expired: false,
        })),
        expiredRoom: seeded.expired.code,
      });
      await output.json("server", { events: await service.collectEvents() });
      if (!session.page.isClosed()) await output.capture(session.page, "admin");
    }
  },
};
