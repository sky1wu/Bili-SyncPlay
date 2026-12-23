import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { until } from "../../../bench/spike/runtime.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import { createAdminExtensionLab } from "./admin-extension.js";
import { SEED_SERVER_OPTIONS, roomDetail } from "./admin-fixtures.js";
import { AdminPage, spaced } from "./admin-page.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";
import { connectSeed, type SeedClient } from "./seed.js";

const RECONNECT_STABILITY_MS = 1500;

export const adminGovernanceClients: Scenario = {
  id: "admin-governance-clients",
  sensitive: true,
  async execute(run, output, metadata) {
    const lab = await createAdminExtensionLab(run, output, metadata, {
      ...SEED_SERVER_OPTIONS,
    });
    const session = await launchAdminSession(
      run,
      output,
      lab.service,
      metadata,
    );
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-governance-clients");
    const { operation } = ops;
    const extraClients: SeedClient[] = [];
    run.defer(() => {
      for (const client of extraClients) client.close();
    });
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
      timeout = 9000,
    ) => until(() => settled(mark, predicate)[0], label, timeout);
    const reloadRooms = async () => {
      await admin.page.goto(lab.service.adminUrl + "rooms", {
        waitUntil: "domcontentloaded",
      });
      await admin.waitPath("/admin-next/rooms");
      await admin.waitNav("rooms");
      await until(async () => {
        try {
          return (await admin.roomsTable()).isVisible();
        } catch {
          return false;
        }
      }, "rooms table after reload");
    };
    const ensureRow = async (code: string) => {
      if ((await admin.rowKeys(await admin.roomsTable())).includes(code))
        return;
      await admin.refreshButton().click();
      await until(
        async () =>
          (await admin.rowKeys(await admin.roomsTable())).includes(code),
        "room row " + code,
        6000,
      );
    };
    const makeIdleRoom = async (name: string) => {
      const owner = await connectSeed(lab.service.wsUrl);
      extraClients.push(owner);
      const identity = await owner.create(name);
      owner.leave(identity.memberToken);
      await until(async () => {
        const { detail } = await roomDetail(
          lab.service,
          lab.fixtureToken,
          identity.roomCode,
        );
        return (
          detail !== undefined &&
          detail.members.length === 0 &&
          detail.room.expiresAt !== null
        );
      }, "idle client-observe fixture " + identity.roomCode);
      owner.close();
      return identity.roomCode;
    };
    const memberOf = async (code: string, ownerMemberId: string) => {
      const { detail } = await roomDetail(lab.service, lab.fixtureToken, code);
      const member = detail?.members.find(
        (item) => item.memberId !== ownerMemberId,
      );
      if (!member)
        throw Error("Missing extension member for observe fixture " + code);
      return member;
    };
    const confirmModalAndWait = async (
      title: string,
      mark: number,
      path: string,
      reason: string,
    ) => {
      await admin.fillReason(title, reason);
      await admin.confirmReason(title);
      const request = await waitOne(
        mark,
        (item) => item.method === "POST" && item.path === path,
        "observe POST " + path,
      );
      await admin.waitReasonModalGone(title);
      return request;
    };
    const openMemberModal = async (
      kind: "kick-member" | "disconnect-session",
      code: string,
      ownerMemberId: string,
    ) => {
      const member = await memberOf(code, ownerMemberId);
      await admin.clickRoomDetailFor(code);
      await admin.waitDrawer(true);
      await until(
        async () => (await admin.drawerTitleText()) === "房间 " + code,
        "drawer title " + code,
      );
      const row = await admin.drawerRow(member.sessionId);
      await row
        .locator("button.ant-btn")
        .filter({
          hasText: spaced(kind === "kick-member" ? "踢出" : "断开会话"),
        })
        .click();
      const title =
        (kind === "kick-member" ? "踢出成员 " : "断开会话 ") +
        member.displayName;
      await admin.waitReasonModal(title);
      return {
        title,
        displayName: member.displayName,
        sessionId: member.sessionId,
        path:
          kind === "kick-member"
            ? "/api/admin/rooms/" +
              code +
              "/members/" +
              member.memberId +
              "/kick"
            : "/api/admin/sessions/" + member.sessionId + "/disconnect",
      };
    };
    const closeDrawerIfOpen = async () => {
      if (await admin.drawerVisible()) {
        await admin.clickDrawerClose();
        await admin.waitDrawer(false);
      }
    };
    const waitPopupError = (
      popup: Awaited<ReturnType<typeof lab.openPopup>>,
      pattern: RegExp,
      timeout = 12000,
    ) =>
      until(
        async () => {
          const message = await popup.errorText().catch(() => "");
          return pattern.test(message) ? message : false;
        },
        "popup error " + pattern,
        timeout,
      );

    try {
      await admin.openAdmin();
      await admin.login(lab.service.username, lab.service.password);

      await operation("admin.client-observe.close-room", async (check) => {
        const room = await lab.joinRoom({
          ownerName: "ObsClose-" + randomUUID().slice(0, 4),
        });
        const popup = await lab.openPopup();
        try {
          await until(
            async () => (await popup.view()).connected,
            "close observe popup connected",
          );
          await reloadRooms();
          await ensureRow(room.code);
          const mark = session.mark();
          await admin.openRowGovernance(room.code, "关闭房间");
          const title = "关闭房间 " + room.code;
          const request = await confirmModalAndWait(
            title,
            mark,
            "/api/admin/rooms/" + room.code + "/close",
            "observe close room",
          );
          const toast = await admin.isVisible(
            "房间 " + room.code + " 已关闭。",
          );
          await waitPopupError(
            popup,
            /当前房间已被管理员关闭|你的连接已被管理员断开|closed by an admin|disconnected.*admin|terminated by an admin/i,
          );
          const view = await until(async () => {
            const current = await popup.view();
            return !current.joined && current.room === "-" ? current : false;
          }, "closed room cleared in popup");
          await check("initiator-visible", request.status === 200 && toast);
          await check(
            "peer-result",
            view.joined === false &&
              view.room === "-" &&
              /当前房间已被管理员关闭|你的连接已被管理员断开|closed by an admin|disconnected.*admin|terminated by an admin/i.test(
                await popup.errorText(),
              ),
          );
        } finally {
          await popup.close().catch(() => undefined);
          room.owner.close();
        }
      });

      await operation(
        "admin.client-observe.clear-shared-video",
        async (check) => {
          const room = await lab.joinRoom({
            ownerName: "ObsClear-" + randomUUID().slice(0, 4),
            shareTitle: "Observe Shared Video",
          });
          const popup = await lab.openPopup();
          try {
            await until(
              async () => (await popup.view()).video !== null,
              "shared video visible before clear",
            );
            const before = await popup.view();
            await reloadRooms();
            await ensureRow(room.code);
            const mark = session.mark();
            await admin.openRowGovernance(room.code, "清空共享视频");
            const title = "清空房间 " + room.code + " 的共享视频";
            const request = await confirmModalAndWait(
              title,
              mark,
              "/api/admin/rooms/" + room.code + "/clear-video",
              "observe clear video",
            );
            const toast = await admin.isVisible(
              "房间 " + room.code + " 的共享视频已清空。",
            );
            const after = await until(async () => {
              const current = await popup.view();
              return current.video === null ? current : false;
            }, "shared video cleared in popup");
            await check("initiator-visible", request.status === 200 && toast);
            await check(
              "peer-result",
              before.video !== null &&
                after.video === null &&
                after.joined &&
                after.room === room.code,
            );
            await popup.leave();
          } finally {
            await popup.close().catch(() => undefined);
            room.owner.close();
          }
        },
      );

      await operation("admin.client-observe.kick-member", async (check) => {
        const room = await lab.joinRoom({
          ownerName: "ObsKick-" + randomUUID().slice(0, 4),
        });
        const popup = await lab.openPopup();
        try {
          await until(
            async () => (await popup.view()).connected,
            "kick observe popup connected",
          );
          const targetMember = await memberOf(
            room.code,
            room.identity.memberId,
          );
          await reloadRooms();
          await ensureRow(room.code);
          const mark = session.mark();
          const opened = await openMemberModal(
            "kick-member",
            room.code,
            room.identity.memberId,
          );
          const request = await confirmModalAndWait(
            opened.title,
            mark,
            opened.path,
            "observe kick member",
          );
          const toast = await admin.isVisible(
            "成员 " + targetMember.displayName + " 已被踢出。",
          );
          await closeDrawerIfOpen();
          await waitPopupError(popup, /你已被管理员移出房间|removed.*admin/i);
          const view = await until(async () => {
            const current = await popup.view();
            return !current.joined && current.room === "-" ? current : false;
          }, "kicked member room cleared");
          await check("initiator-visible", request.status === 200 && toast);
          await check(
            "peer-result",
            view.joined === false &&
              view.room === "-" &&
              /你已被管理员移出房间|removed.*admin/i.test(
                await popup.errorText(),
              ),
          );
        } finally {
          await popup.close().catch(() => undefined);
          room.owner.close();
        }
      });

      for (const aspect of [
        "clear-room",
        "stop-reconnect",
        "show-error",
      ] as const) {
        await operation(
          "admin.client-observe.disconnect-session." + aspect,
          async (check) => {
            const room = await lab.joinRoom({
              ownerName: "ObsDisc-" + randomUUID().slice(0, 4),
            });
            const popup = await lab.openPopup();
            try {
              await until(
                async () => (await popup.view()).connected,
                "disconnect observe popup connected",
              );
              const connectionsBefore = lab.network.connections;
              const attemptsBefore = lab.network.attempts;
              await reloadRooms();
              await ensureRow(room.code);
              const mark = session.mark();
              const opened = await openMemberModal(
                "disconnect-session",
                room.code,
                room.identity.memberId,
              );
              await confirmModalAndWait(
                opened.title,
                mark,
                opened.path,
                "observe disconnect session",
              );
              const toast = await admin.isVisible(
                "已断开 " + opened.displayName + " 的会话。",
              );
              const memberRowGone = await until(
                async () =>
                  (await (await admin.drawerRow(opened.sessionId)).count()) ===
                  0,
                "disconnected member row removed",
                5000,
              ).catch(() => false);
              await closeDrawerIfOpen();
              await waitPopupError(
                popup,
                /你的连接已被管理员断开|disconnected.*admin|terminated by an admin/i,
              );
              const view = await until(async () => {
                const current = await popup.view();
                return !current.joined && current.room === "-"
                  ? current
                  : false;
              }, "disconnected session cleared");
              let stable = true;
              if (aspect === "stop-reconnect") {
                await delay(RECONNECT_STABILITY_MS + 100);
                stable =
                  lab.network.connections === connectionsBefore &&
                  lab.network.attempts === attemptsBefore &&
                  (await popup.view()).joined === false &&
                  !(await popup.view()).connected;
              }
              await check(
                "initiator-visible",
                toast === true && memberRowGone === true,
              );
              if (aspect === "clear-room") {
                await check(
                  "peer-result",
                  view.joined === false &&
                    view.room === "-" &&
                    view.connected === false,
                );
              } else if (aspect === "stop-reconnect") {
                await check(
                  "peer-result",
                  stable &&
                    lab.network.connections === connectionsBefore &&
                    lab.network.attempts === attemptsBefore,
                );
              } else {
                await check(
                  "peer-result",
                  /你的连接已被管理员断开|disconnected.*admin|terminated by an admin/i.test(
                    await popup.errorText(),
                  ) &&
                    view.joined === false &&
                    view.room === "-",
                );
              }
            } finally {
              await popup.close().catch(() => undefined);
              room.owner.close();
            }
          },
        );
      }

      await operation(
        "admin.client-observe.batch.close-room",
        async (check) => {
          const roomA = await lab.joinRoom({
            ownerName: "ObsBatchA-" + randomUUID().slice(0, 4),
          });
          const ownerB = await connectSeed(lab.service.wsUrl);
          extraClients.push(ownerB);
          const roomB = await ownerB.create(
            "ObsBatchB-" + randomUUID().slice(0, 4),
          );
          const popup = await lab.openPopup();
          try {
            await until(
              async () => (await popup.view()).connected,
              "batch close observe connected",
            );
            await reloadRooms();
            await ensureRow(roomA.code);
            await ensureRow(roomB.roomCode);
            await admin.selectRoomRow(roomA.code);
            await admin.selectRoomRow(roomB.roomCode);
            await until(
              async () =>
                (
                  await admin.page.locator(".rooms-filter-card").innerText()
                ).includes("已选 2 个房间"),
              "batch close observe selection",
            );
            const mark = session.mark();
            await admin.batchButton("批量关闭");
            const title = "批量关闭 2 个房间";
            await admin.waitReasonModal(title);
            const request = await confirmModalAndWait(
              title,
              mark,
              "/api/admin/rooms/" + roomA.code + "/close",
              "observe batch close",
            );
            await until(
              () => admin.modalVisible("批量关闭结果"),
              "batch close observe result",
            );
            const resultText = await admin
              .modalTitle("批量关闭结果")
              .innerText();
            await waitPopupError(
              popup,
              /当前房间已被管理员关闭|你的连接已被管理员断开|closed by an admin|disconnected.*admin|terminated by an admin/i,
            );
            const view = await until(async () => {
              const current = await popup.view();
              return !current.joined && current.room === "-" ? current : false;
            }, "batch closed room cleared in popup");
            const posts = settled(
              mark,
              (item) =>
                item.method === "POST" &&
                /^\/api\/admin\/rooms\/[^/]+\/close$/.test(item.path),
            );
            await check(
              "initiator-visible",
              request.status === 200 &&
                resultText.includes("成功 2 个，失败 0 个。"),
            );
            await check(
              "peer-result",
              posts.length === 2 &&
                posts.every((item) => item.status === 200) &&
                view.joined === false &&
                view.room === "-",
            );
            await admin.closeModal("批量关闭结果");
          } finally {
            await popup.close().catch(() => undefined);
            roomA.owner.close();
            ownerB.close();
          }
        },
      );

      const expireObserve = async (
        key: string,
        batch: boolean,
      ): Promise<void> => {
        await operation(key, async (check) => {
          const roomA = await lab.joinRoom({
            ownerName: "ObsExpA-" + randomUUID().slice(0, 4),
          });
          const popup = await lab.openPopup();
          const roomB = batch
            ? await makeIdleRoom("ObsExpB-" + randomUUID().slice(0, 4))
            : undefined;
          try {
            await until(
              async () => (await popup.view()).connected,
              "expire observe connected",
            );
            roomA.owner.close();
            lab.network.offline = true;
            lab.network.drop();
            await lab.client.context.setOffline(true);
            await until(
              async () => {
                const { detail } = await roomDetail(
                  lab.service,
                  lab.fixtureToken,
                  roomA.code,
                );
                return (
                  detail !== undefined &&
                  detail.members.length === 0 &&
                  detail.room.expiresAt !== null
                );
              },
              "offline observe room idle",
              9000,
            );
            await reloadRooms();
            await ensureRow(roomA.code);
            if (roomB) await ensureRow(roomB);
            const mark = session.mark();
            let request: AdminRequest;
            let adminVisible: boolean;
            if (batch) {
              await admin.selectRoomRow(roomA.code);
              await admin.selectRoomRow(roomB!);
              await until(
                async () =>
                  (
                    await admin.page.locator(".rooms-filter-card").innerText()
                  ).includes("已选 2 个房间"),
                "batch expire observe selection",
              );
              await admin.batchButton("批量过期");
              const title = "批量提前过期 2 个房间";
              await admin.waitReasonModal(title);
              request = await confirmModalAndWait(
                title,
                mark,
                "/api/admin/rooms/" + roomA.code + "/expire",
                "observe batch expire",
              );
              await until(
                () => admin.modalVisible("批量提前过期结果"),
                "batch expire observe result",
              );
              const resultText = await admin
                .modalTitle("批量提前过期结果")
                .innerText();
              adminVisible = resultText.includes("成功 2 个，失败 0 个。");
            } else {
              await admin.openRowGovernance(roomA.code, "提前过期");
              const title = "提前过期房间 " + roomA.code;
              request = await confirmModalAndWait(
                title,
                mark,
                "/api/admin/rooms/" + roomA.code + "/expire",
                "observe expire",
              );
              adminVisible = await admin.isVisible(
                "房间 " + roomA.code + " 已提前过期。",
              );
            }
            await lab.client.context.setOffline(false);
            lab.network.offline = false;
            await waitPopupError(
              popup,
              /房间不存在|room was not found/i,
              20000,
            );
            const view = await until(
              async () => {
                const current = await popup.view();
                return !current.joined && current.room === "-"
                  ? current
                  : false;
              },
              "expired room cleared after reconnect",
              20000,
            );
            await check(
              "initiator-visible",
              request.status === 200 && adminVisible,
            );
            await check(
              "peer-result",
              view.joined === false &&
                view.room === "-" &&
                /房间不存在|room was not found/i.test(await popup.errorText()),
            );
            if (batch && (await admin.modalVisible("批量提前过期结果")))
              await admin.closeModal("批量提前过期结果");
          } finally {
            await lab.client.context.setOffline(false).catch(() => undefined);
            lab.network.offline = false;
            await popup.close().catch(() => undefined);
          }
        });
      };
      await expireObserve("admin.client-observe.expire-room", false);
      await expireObserve("admin.client-observe.batch.expire-room", true);

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F043" &&
              item.operationKey.startsWith("admin.client-observe."),
          )
          .map((item) => item.operationKey),
      );
    } finally {
      await ops.save();
      await output.json("admin", {
        requests: session.requests,
        tokenCaptured: session.token.length > 0,
      });
      await output.json("server", {
        events: await lab.service.collectEvents(),
      });
      if (!session.page.isClosed()) await output.capture(session.page, "admin");
      if (!lab.client.page.isClosed())
        await output.capture(lab.client.page, "member-page");
    }
  },
};
