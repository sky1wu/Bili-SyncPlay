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

const STABILITY_MS = 1000;
type ActiveCancelKind =
  "close-room" | "clear-shared-video" | "kick-member" | "disconnect-session";

const cancelDefs = {
  "close-room": {
    menu: "关闭房间",
    title: (code: string) => "关闭房间 " + code,
  },
  "expire-room": {
    menu: "提前过期",
    title: (code: string) => "提前过期房间 " + code,
  },
  "clear-shared-video": {
    menu: "清空共享视频",
    title: (code: string) => "清空房间 " + code + " 的共享视频",
  },
} as const;

export const adminGovernanceCancel: Scenario = {
  id: "admin-governance-cancel",
  sensitive: true,
  async execute(run, output, metadata) {
    const lab = await createAdminExtensionLab(run, output, metadata, {
      ...SEED_SERVER_OPTIONS,
    });
    const session = await launchAdminSession(run, output, lab.service);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-governance-cancel");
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
    const snapshot = async (code: string) => {
      const { status, detail } = await roomDetail(
        lab.service,
        lab.fixtureToken,
        code,
      );
      return JSON.stringify({
        status,
        room: detail?.room,
        members: detail?.members
          .map((member) => ({
            memberId: member.memberId,
            sessionId: member.sessionId,
            displayName: member.displayName,
          }))
          .sort((left, right) => left.sessionId.localeCompare(right.sessionId)),
      });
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
      }, "idle cancel fixture " + identity.roomCode);
      owner.close();
      return identity.roomCode;
    };
    const governancePost = (item: AdminRequest) =>
      item.method === "POST" &&
      (item.path.startsWith("/api/admin/rooms/") ||
        item.path.startsWith("/api/admin/sessions/"));
    const checkCancel = async (
      mark: number,
      started: number,
      titles: { title: string; modalTitle: string },
      before: { rooms: string[]; client: unknown },
      after: { rooms: string[]; client: unknown },
      extensionConnections?: { before: number; after: number },
    ) => {
      const elapsed = performance.now() - started;
      return {
        elapsed,
        modalGone: !(await admin
          .reasonModal(titles.modalTitle)
          .isVisible()
          .catch(() => false)),
        requests: settled(mark, governancePost),
        roomsUnchanged:
          JSON.stringify(before.rooms) === JSON.stringify(after.rooms),
        clientUnchanged:
          JSON.stringify(before.client) === JSON.stringify(after.client) &&
          (extensionConnections === undefined ||
            extensionConnections.before === extensionConnections.after),
      };
    };

    type Opened = {
      title: string;
      modalTitle: string;
      close: () => Promise<void>;
    };
    const openRowCancel = async (
      kind: "close-room" | "clear-shared-video" | "expire-room",
      code: string,
    ): Promise<Opened> => {
      const def = cancelDefs[kind];
      await admin.openRowGovernance(code, def.menu);
      const modalTitle = def.title(code);
      await admin.waitReasonModal(modalTitle);
      return {
        title: modalTitle,
        modalTitle,
        close: async () => {
          await admin.cancelReason(modalTitle);
          await admin.waitReasonModalGone(modalTitle);
        },
      };
    };
    const openMemberCancel = async (
      kind: "kick-member" | "disconnect-session",
      code: string,
    ): Promise<Opened> => {
      const { detail } = await roomDetail(lab.service, lab.fixtureToken, code);
      const target = detail?.members.find(
        (member) =>
          member.displayName !== detail?.members[0]?.displayName ||
          member.sessionId !== detail?.members[0]?.sessionId,
      );
      // The Node fixture owner is the first member created; the real extension
      // is the other seat in the room.
      const extensionMember =
        detail?.members.find(
          (member) => member.memberId !== detail.members[0]?.memberId,
        ) ??
        detail?.members[1] ??
        target;
      if (!extensionMember)
        throw Error("No extension member found for cancel fixture " + code);
      await until(
        async () => (await admin.drawerTitleText()) === "房间 " + code,
        "drawer title",
      );
      const row = await admin.drawerRow(extensionMember.sessionId);
      await row
        .locator("button.ant-btn")
        .filter({
          hasText: spaced(kind === "kick-member" ? "踢出" : "断开会话"),
        })
        .click();
      const modalTitle =
        (kind === "kick-member" ? "踢出成员 " : "断开会话 ") +
        extensionMember.displayName;
      await admin.waitReasonModal(modalTitle);
      return {
        title: modalTitle,
        modalTitle,
        close: async () => {
          await admin.cancelReason(modalTitle);
          await admin.waitReasonModalGone(modalTitle);
        },
      };
    };

    try {
      await admin.openAdmin();
      await admin.login(lab.service.username, lab.service.password);

      for (const kind of [
        "close-room",
        "clear-shared-video",
        "kick-member",
        "disconnect-session",
      ] as const satisfies readonly ActiveCancelKind[]) {
        await operation(
          "admin.governance." + kind + ".cancel",
          async (check) => {
            const ownerName = "Can-" + randomUUID().slice(0, 6);
            const room = await lab.joinRoom({
              ownerName,
              ...(kind === "clear-shared-video"
                ? { shareTitle: "Cancel Shared Video" }
                : {}),
            });
            const popup = await lab.openPopup();
            try {
              await until(async () => {
                const view = await popup.view();
                return view.joined && view.connected;
              }, "extension popup joined for cancel");
              if (kind === "clear-shared-video")
                await until(
                  async () => (await popup.view()).video !== null,
                  "shared video visible in popup",
                );
              await reloadRooms();
              await ensureRow(room.code);
              if (kind === "kick-member" || kind === "disconnect-session") {
                await admin.clickRoomDetailFor(room.code);
                await admin.waitDrawer(true);
                await until(
                  async () =>
                    (await admin.drawerTitleText()) === "房间 " + room.code,
                  "drawer for cancel",
                );
              }
              const beforeView = await popup.view();
              const connectionsBefore = lab.network.connections;
              const roomBefore = await snapshot(room.code);
              const mark = session.mark();
              const started = performance.now();
              const open = async () =>
                kind === "kick-member" || kind === "disconnect-session"
                  ? openMemberCancel(kind, room.code)
                  : openRowCancel(kind, room.code);
              const reason = "cancel reason " + randomUUID();
              let opened = await open();
              await admin.fillReason(opened.modalTitle, reason);
              const filled = await admin.reasonModalState(opened.modalTitle);
              await opened.close();
              const closed = !(await admin
                .reasonModal(opened.modalTitle)
                .isVisible()
                .catch(() => false));
              opened = await open();
              const reopened = await admin.reasonModalState(opened.modalTitle);
              await opened.close();
              await delay(STABILITY_MS + 100);
              const afterView = await popup.view();
              const roomAfter = await snapshot(room.code);
              const evidence = await checkCancel(
                mark,
                started,
                opened,
                { rooms: [roomBefore], client: beforeView },
                { rooms: [roomAfter], client: afterView },
                {
                  before: connectionsBefore,
                  after: lab.network.connections,
                },
              );
              await check(
                "initiator-visible",
                filled.visible &&
                  filled.title === opened.title &&
                  filled.reason === reason &&
                  closed,
              );
              await check("closed", closed && evidence.modalGone);
              await check(
                "reopen-reset",
                reopened.visible &&
                  reopened.title === opened.title &&
                  reopened.reason === "" &&
                  !reopened.error &&
                  !reopened.loading &&
                  !reopened.disabled,
              );
              await check(
                "stability-window",
                evidence.elapsed >= STABILITY_MS && evidence.modalGone,
              );
              await check("no-request", evidence.requests.length === 0);
              await check("room-unchanged", evidence.roomsUnchanged);
              await check("client-unchanged", evidence.clientUnchanged);
            } finally {
              if (kind === "kick-member" || kind === "disconnect-session") {
                if (await admin.drawerVisible()) {
                  await admin.clickDrawerClose();
                  await admin.waitDrawer(false);
                }
              }
              await popup.leave();
              await popup.close();
              room.owner.close();
            }
          },
        );
      }

      await operation(
        "admin.governance.batch.close-room.cancel",
        async (check) => {
          const roomA = await lab.joinRoom({
            ownerName: "CanBatchA-" + randomUUID().slice(0, 4),
          });
          const ownerB = await connectSeed(lab.service.wsUrl);
          extraClients.push(ownerB);
          const roomB = await ownerB.create(
            "CanBatchB-" + randomUUID().slice(0, 4),
          );
          const popup = await lab.openPopup();
          try {
            await until(
              async () => (await popup.view()).connected,
              "extension joined batch cancel",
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
              "batch cancel selection",
            );
            const modalTitle = "批量关闭 2 个房间";
            const beforeView = await popup.view();
            const connectionsBefore = lab.network.connections;
            const beforeA = await snapshot(roomA.code);
            const beforeB = await snapshot(roomB.roomCode);
            const mark = session.mark();
            const started = performance.now();
            await admin.batchButton("批量关闭");
            await admin.waitReasonModal(modalTitle);
            const reason = "batch cancel reason " + randomUUID();
            await admin.fillReason(modalTitle, reason);
            const filled = await admin.reasonModalState(modalTitle);
            await admin.cancelReason(modalTitle);
            await admin.waitReasonModalGone(modalTitle);
            const closed = !(await admin
              .reasonModal(modalTitle)
              .isVisible()
              .catch(() => false));
            await admin.batchButton("批量关闭");
            await admin.waitReasonModal(modalTitle);
            const reopened = await admin.reasonModalState(modalTitle);
            await admin.cancelReason(modalTitle);
            await admin.waitReasonModalGone(modalTitle);
            await delay(STABILITY_MS + 100);
            const afterView = await popup.view();
            const afterA = await snapshot(roomA.code);
            const afterB = await snapshot(roomB.roomCode);
            const evidence = await checkCancel(
              mark,
              started,
              { title: modalTitle, modalTitle },
              { rooms: [beforeA, beforeB], client: beforeView },
              { rooms: [afterA, afterB], client: afterView },
              {
                before: connectionsBefore,
                after: lab.network.connections,
              },
            );
            await check(
              "initiator-visible",
              filled.visible &&
                filled.title === modalTitle &&
                filled.reason === reason &&
                closed,
            );
            await check("closed", closed && evidence.modalGone);
            await check(
              "reopen-reset",
              reopened.visible &&
                reopened.title === modalTitle &&
                reopened.reason === "" &&
                !reopened.error &&
                !reopened.loading &&
                !reopened.disabled,
            );
            await check(
              "stability-window",
              evidence.elapsed >= STABILITY_MS && evidence.modalGone,
            );
            await check("no-request", evidence.requests.length === 0);
            await check("room-unchanged", evidence.roomsUnchanged);
            await check("client-unchanged", evidence.clientUnchanged);
          } finally {
            await popup.leave();
            await popup.close();
            roomA.owner.close();
            ownerB.close();
          }
        },
      );

      for (const kind of ["expire-room", "batch.expire-room"] as const) {
        const key =
          kind === "expire-room"
            ? "admin.governance.expire-room.cancel"
            : "admin.governance.batch.expire-room.cancel";
        await operation(key, async (check) => {
          const codeA = await makeIdleRoom(
            "CanExpA-" + randomUUID().slice(0, 4),
          );
          const codeB =
            kind === "batch.expire-room"
              ? await makeIdleRoom("CanExpB-" + randomUUID().slice(0, 4))
              : undefined;
          const popup = await lab.openPopup();
          try {
            const beforeView = await popup.view();
            const connectionsBefore = lab.network.connections;
            const beforeA = await snapshot(codeA);
            const beforeB = codeB ? await snapshot(codeB) : beforeA;
            await reloadRooms();
            await ensureRow(codeA);
            if (codeB) await ensureRow(codeB);
            const modalTitle =
              kind === "expire-room"
                ? "提前过期房间 " + codeA
                : "批量提前过期 2 个房间";
            const open = async () => {
              if (kind === "expire-room") {
                await admin.openRowGovernance(codeA, "提前过期");
                await admin.waitReasonModal(modalTitle);
              } else {
                const selected = await admin.page
                  .locator(".rooms-filter-card")
                  .innerText();
                if (!selected.includes("已选 2 个房间")) {
                  await admin.selectRoomRow(codeA);
                  await admin.selectRoomRow(codeB!);
                  await until(
                    async () =>
                      (
                        await admin.page
                          .locator(".rooms-filter-card")
                          .innerText()
                      ).includes("已选 2 个房间"),
                    "batch expire cancel selection",
                  );
                }
                await admin.batchButton("批量过期");
                await admin.waitReasonModal(modalTitle);
              }
            };
            const mark = session.mark();
            const started = performance.now();
            await open();
            const reason = "expire cancel reason " + randomUUID();
            await admin.fillReason(modalTitle, reason);
            const filled = await admin.reasonModalState(modalTitle);
            await admin.cancelReason(modalTitle);
            await admin.waitReasonModalGone(modalTitle);
            const closed = !(await admin
              .reasonModal(modalTitle)
              .isVisible()
              .catch(() => false));
            await open();
            const reopened = await admin.reasonModalState(modalTitle);
            await admin.cancelReason(modalTitle);
            await admin.waitReasonModalGone(modalTitle);
            await delay(STABILITY_MS + 100);
            const afterView = await popup.view();
            const afterA = await snapshot(codeA);
            const afterB = codeB ? await snapshot(codeB) : afterA;
            const evidence = await checkCancel(
              mark,
              started,
              { title: modalTitle, modalTitle },
              { rooms: [beforeA, beforeB], client: beforeView },
              { rooms: [afterA, afterB], client: afterView },
              {
                before: connectionsBefore,
                after: lab.network.connections,
              },
            );
            await check(
              "initiator-visible",
              filled.visible &&
                filled.title === modalTitle &&
                filled.reason === reason &&
                closed,
            );
            await check("closed", closed && evidence.modalGone);
            await check(
              "reopen-reset",
              reopened.visible &&
                reopened.title === modalTitle &&
                reopened.reason === "" &&
                !reopened.error &&
                !reopened.loading &&
                !reopened.disabled,
            );
            await check(
              "stability-window",
              evidence.elapsed >= STABILITY_MS && evidence.modalGone,
            );
            await check("no-request", evidence.requests.length === 0);
            await check("room-unchanged", evidence.roomsUnchanged);
            await check("client-unchanged", evidence.clientUnchanged);
          } finally {
            await popup.close();
          }
        });
      }

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F042" &&
              item.operationKey.endsWith(".cancel"),
          )
          .map((item) => item.operationKey),
      );
    } finally {
      await ops.save();
      await output.json("admin", {
        requests: session.requests,
        tokenCaptured: session.token.length > 0,
      });
      await output.json("server", { events: lab.service.events });
      if (!session.page.isClosed()) await output.capture(session.page, "admin");
    }
  },
};
