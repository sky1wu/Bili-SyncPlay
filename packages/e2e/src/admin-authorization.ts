import { until } from "../../../bench/spike/runtime.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import { SEED_SERVER_OPTIONS } from "./admin-fixtures.js";
import { AdminPage, spaced } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";
import { SEED_ORIGIN, connectSeed } from "./seed.js";
import type { AdminRole } from "../../../server/src/admin/types.js";

function roleScenario(role: AdminRole): Scenario {
  const prefix = "admin.authorization." + role;
  return {
    id: "admin-role-" + role,
    sensitive: true,
    async execute(run, output, metadata) {
      const service = await prepareAdminServer(run, output, {
        role,
        sessionTtlMs: 3_600_000,
        ...SEED_SERVER_OPTIONS,
      });
      await service.start([SEED_ORIGIN]);
      const owner = await connectSeed(service.wsUrl);
      const identity = await owner.create("RoleOwner");
      run.defer(() => owner.close());
      const session = await launchAdminSession(run, output, service, metadata);
      const admin = new AdminPage(session);
      const ops = operations(run, output, metadata, "admin-role-" + role);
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
      try {
        await admin.openAdmin();
        await admin.login(service.username, service.password);
        await admin.clickMenu("rooms");
        await admin.waitNav("rooms");
        await until(
          async () =>
            (await admin.rowKeys(await admin.roomsTable())).includes(
              identity.roomCode,
            ),
          "role fixture room listed",
        );
        const row = await admin.roomsRow(identity.roomCode);
        const rowGovernance = row
          .locator("button.ant-btn")
          .filter({ hasText: /治\s*理/ });
        const rowCheckboxes = await (
          await admin.roomsTable()
        )
          .locator(".ant-table-tbody tr.ant-table-row .ant-checkbox-wrapper")
          .count();
        await operation(prefix + ".ui-visibility", async (check) => {
          const viewer = role === "viewer";
          const account = await admin.page
            .locator(".admin-layout__account")
            .innerText();
          const rowMatches = viewer
            ? (await rowGovernance.count()) === 0 && rowCheckboxes === 0
            : (await rowGovernance.first().isVisible()) && rowCheckboxes > 0;

          await admin.clickRoomDetailFor(identity.roomCode);
          await admin.waitDrawer(true);
          const drawer = admin.page.locator(".ant-drawer-body");
          // The drawer opens on a spinner. Wait for read-only content in every role.
          await admin.visible("在线成员（1）");
          await drawer
            .locator("tr.ant-table-row")
            .getByText("RoleOwner", { exact: true })
            .waitFor({ state: "visible", timeout: 6000 });
          const drawerTitle = await admin.drawerTitleText();
          const controls = await Promise.all(
            ["关闭房间", "提前过期", "清空共享视频", "踢出", "断开会话"].map(
              async (label) => {
                const button = drawer
                  .locator("button.ant-btn")
                  .filter({ hasText: new RegExp(`^${spaced(label).source}$`) });
                return viewer
                  ? (await button.count()) === 0
                  : button.isVisible();
              },
            ),
          );
          await admin.clickDrawerClose();
          await admin.waitDrawer(false);
          await admin.clickMenu("announcement");
          await admin.waitNav("announcement");
          await admin.visible("当前没有公告");
          const publishMatches = viewer
            ? !(await admin.isVisible("发布公告"))
            : await admin.page
                .locator("button.ant-btn")
                .filter({ hasText: /发布公告/ })
                .isVisible();
          await check(
            "initiator-visible",
            account.includes(service.username) &&
              account.includes(role) &&
              rowMatches &&
              drawerTitle === "房间 " + identity.roomCode &&
              controls.every(Boolean) &&
              publishMatches,
          );
        });

        if (role === "viewer") {
          await operation(prefix + ".server-rejection", async (check) => {
            await admin.clickMenu("rooms");
            await admin.waitNav("rooms");
            await until(
              async () =>
                (await admin.rowKeys(await admin.roomsTable())).includes(
                  identity.roomCode,
                ),
              "viewer room listed",
            );
            const hiddenWriteEntry =
              (await (
                await admin.roomsRow(identity.roomCode)
              )
                .locator("button.ant-btn")
                .filter({ hasText: /治\s*理/ })
                .count()) === 0;
            const token = await session.readyToken();
            const closeAttempt = await service.api(
              token,
              "rooms/" + encodeURIComponent(identity.roomCode) + "/close",
              { method: "POST", body: { reason: "viewer direct attempt" } },
            );
            const publishAttempt = await service.api(token, "announcement", {
              method: "POST",
              body: {
                level: "info",
                message: "viewer must not publish",
                expiresAt: Date.now() + 60_000,
              },
            });
            await check("initiator-visible", hiddenWriteEntry);
            await check(
              "server-result",
              closeAttempt.status === 403 &&
                closeAttempt.error?.code === "forbidden" &&
                publishAttempt.status === 403 &&
                publishAttempt.error?.code === "forbidden",
            );
          });
        } else {
          await operation(prefix + ".server-success", async (check) => {
            await admin.clickMenu("rooms");
            await admin.waitNav("rooms");
            await until(
              async () =>
                (await admin.rowKeys(await admin.roomsTable())).includes(
                  identity.roomCode,
                ),
              "role room listed for governance",
            );
            const mark = session.mark();
            await admin.openRowGovernance(identity.roomCode, "关闭房间");
            const title = "关闭房间 " + identity.roomCode;
            await admin.fillReason(title, "role matrix " + role);
            await admin.confirmReason(title);
            const request = await until(
              () =>
                settled(
                  mark,
                  (item) =>
                    item.method === "POST" &&
                    item.path ===
                      "/api/admin/rooms/" +
                        encodeURIComponent(identity.roomCode) +
                        "/close",
                )[0],
              "role close-room response",
            );
            await admin.waitReasonModalGone(title);
            await until(
              async () =>
                !(await admin.rowKeys(await admin.roomsTable())).includes(
                  identity.roomCode,
                ),
              "role room removed from list",
            );
            const toastVisible = await admin.isVisible(
              "房间 " + identity.roomCode + " 已关闭。",
            );
            const detail = await service.api(
              await session.readyToken(),
              "rooms/" + encodeURIComponent(identity.roomCode),
            );
            await check(
              "initiator-visible",
              toastVisible &&
                !(await admin
                  .reasonModal(title)
                  .isVisible()
                  .catch(() => false)) &&
                !(await admin.rowKeys(await admin.roomsTable())).includes(
                  identity.roomCode,
                ),
            );
            await check(
              "server-result",
              request.status === 200 &&
                request.bearer === "same" &&
                detail.status === 404,
            );
          });
        }
        ops.finish(
          catalog
            .filter(
              (item) =>
                item.requirementId === "REQ-F044" &&
                item.operationKey.startsWith(prefix + "."),
            )
            .map((item) => item.operationKey),
        );
      } finally {
        await ops.save();
        await output.json("admin", {
          requests: session.requests,
          tokenCaptured: session.token.length > 0,
          role,
          roomCode: identity.roomCode,
        });
        await service.saveEvents();
        if (!session.page.isClosed())
          await output.capture(session.page, "admin");
      }
    },
  };
}

export const adminRoleViewer = roleScenario("viewer");
export const adminRoleOperator = roleScenario("operator");
export const adminRoleAdmin = roleScenario("admin");
