import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { until } from "../../../bench/spike/runtime.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import {
  SEED_SERVER_OPTIONS,
  auditList,
  roomDetail,
} from "./admin-fixtures.js";
import { AdminPage, spaced } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";
import { SEED_ORIGIN, connectSeed, type SeedClient } from "./seed.js";

const STABILITY_MS = 1000;
type RowKind = "close-room" | "expire-room" | "clear-shared-video";
type MemberKind = "kick-member" | "disconnect-session";
type SingleKind = RowKind | MemberKind;

const rowDefs = {
  "close-room": {
    menu: "关闭房间",
    audit: "close_room",
    path: (code: string) => "/api/admin/rooms/" + code + "/close",
    title: (code: string) => "关闭房间 " + code,
    toast: (code: string) => "房间 " + code + " 已关闭。",
  },
  "expire-room": {
    menu: "提前过期",
    audit: "expire_room",
    path: (code: string) => "/api/admin/rooms/" + code + "/expire",
    title: (code: string) => "提前过期房间 " + code,
    toast: (code: string) => "房间 " + code + " 已提前过期。",
  },
  "clear-shared-video": {
    menu: "清空共享视频",
    audit: "clear_room_video",
    path: (code: string) => "/api/admin/rooms/" + code + "/clear-video",
    title: (code: string) => "清空房间 " + code + " 的共享视频",
    toast: (code: string) => "房间 " + code + " 的共享视频已清空。",
  },
} as const;

const memberDefs = {
  "kick-member": {
    button: "踢出",
    audit: "kick_member",
    path: (code: string, memberId: string) =>
      "/api/admin/rooms/" + code + "/members/" + memberId + "/kick",
    title: (displayName: string) => "踢出成员 " + displayName,
    toast: (displayName: string) => "成员 " + displayName + " 已被踢出。",
  },
  "disconnect-session": {
    button: "断开会话",
    audit: "disconnect_session",
    path: (_code: string, _memberId: string, sessionId: string) =>
      "/api/admin/sessions/" + sessionId + "/disconnect",
    title: (displayName: string) => "断开会话 " + displayName,
    toast: (displayName: string) => "已断开 " + displayName + " 的会话。",
  },
} as const;

type MemberInfo = {
  memberId: string;
  sessionId: string;
  displayName: string;
};

type ActionOutcome = {
  modal: Awaited<ReturnType<AdminPage["reasonModalState"]>>;
  typed: string;
  request: AdminRequest;
  toast: boolean;
  modalGone: boolean;
};

type BatchOutcome = {
  preState: Awaited<ReturnType<AdminPage["reasonModalState"]>>;
  typed: string;
  requests: AdminRequest[];
  resultTitle: string;
  resultText: string;
};

export const adminGovernanceSingle: Scenario = {
  id: "admin-governance-single",
  sensitive: true,
  async execute(run, output, metadata) {
    const service = await prepareAdminServer(run, output, {
      sessionTtlMs: 3_600_000,
      ...SEED_SERVER_OPTIONS,
    });
    await service.start([SEED_ORIGIN]);
    const fixtureToken = await service.apiLogin();
    const allClients: SeedClient[] = [];
    run.defer(() => {
      for (const client of allClients) client.close();
    });
    const session = await launchAdminSession(run, output, service, metadata);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-governance-single");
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
      timeout = 9000,
    ) => until(() => settled(mark, predicate)[0], label, timeout);
    const reloadRooms = async () => {
      await admin.page.goto(service.adminUrl + "rooms", {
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

    const makeActiveRoom = async (
      name: string,
      options: { share?: boolean } = {},
    ) => {
      const clients: SeedClient[] = [];
      const owner = await connectSeed(service.wsUrl);
      allClients.push(owner);
      clients.push(owner);
      const identity = await owner.create(name);
      if (options.share)
        await owner.share(
          identity.memberToken,
          "Governance Seed Video",
          "BV1gov0001",
        );
      return {
        code: identity.roomCode,
        owner,
        identity,
        close: () => {
          for (const client of clients) client.close();
        },
      };
    };
    const makeIdleRoom = async (name: string) => {
      const owner = await connectSeed(service.wsUrl);
      allClients.push(owner);
      const identity = await owner.create(name);
      owner.leave(identity.memberToken);
      await until(async () => {
        const { detail } = await roomDetail(
          service,
          fixtureToken,
          identity.roomCode,
        );
        return (
          detail !== undefined &&
          detail.members.length === 0 &&
          detail.room.expiresAt !== null
        );
      }, "idle governance fixture " + identity.roomCode);
      owner.close();
      return { code: identity.roomCode, close: () => owner.close() };
    };
    const memberOf = async (code: string): Promise<MemberInfo> => {
      const { detail, status } = await roomDetail(service, fixtureToken, code);
      const member = detail?.members[0];
      if (status !== 200 || !member)
        throw Error("Missing governance fixture member for " + code);
      return {
        memberId: member.memberId,
        sessionId: member.sessionId,
        displayName: member.displayName,
      };
    };
    const auditHasReason = async (
      action: string,
      targetId: string,
      reason: string,
    ) => {
      const list = await auditList(service, fixtureToken, {
        action,
        targetId,
        pageSize: 10,
      });
      return list.items.some(
        (item) =>
          item.result === "ok" &&
          (item.reason === reason || item.request?.reason === reason),
      );
    };
    const stateChanged = async (
      kind: SingleKind,
      code: string,
      member?: MemberInfo,
    ) => {
      const { status, detail } = await roomDetail(service, fixtureToken, code);
      switch (kind) {
        case "close-room":
        case "expire-room":
          return status === 404;
        case "clear-shared-video":
          return status === 200 && detail?.room.sharedVideo === null;
        case "kick-member":
          return (
            status === 200 &&
            detail !== undefined &&
            !detail.members.some((item) => item.memberId === member?.memberId)
          );
        case "disconnect-session":
          return (
            status === 200 &&
            detail !== undefined &&
            !detail.members.some((item) => item.sessionId === member?.sessionId)
          );
      }
    };

    const runRowAction = async (
      kind: RowKind,
      code: string,
      reason?: string,
    ): Promise<ActionOutcome> => {
      const def = rowDefs[kind];
      const title = def.title(code);
      await reloadRooms();
      await ensureRow(code);
      const mark = session.mark();
      await admin.openRowGovernance(code, def.menu);
      await admin.waitReasonModal(title);
      const modal = await admin.reasonModalState(title);
      if (reason !== undefined) await admin.fillReason(title, reason);
      const typed =
        reason === undefined
          ? ""
          : await admin.reasonModal(title).locator("textarea").inputValue();
      await admin.confirmReason(title);
      const request = await waitOne(
        mark,
        (item) => item.method === "POST" && item.path === def.path(code),
        kind + " response",
      );
      await admin.waitReasonModalGone(title);
      const toast = await admin.visible(def.toast(code));
      const modalGone = !(await admin
        .reasonModal(title)
        .isVisible()
        .catch(() => false));
      return { modal, typed, request, toast, modalGone };
    };
    const runMemberAction = async (
      kind: MemberKind,
      code: string,
      member: MemberInfo,
      reason?: string,
    ): Promise<ActionOutcome> => {
      const def = memberDefs[kind];
      const title = def.title(member.displayName);
      await reloadRooms();
      await ensureRow(code);
      const mark = session.mark();
      await admin.clickRoomDetailFor(code);
      await admin.waitDrawer(true);
      await until(
        async () => (await admin.drawerTitleText()) === "房间 " + code,
        "room drawer " + code,
      );
      const row = await admin.drawerRow(member.sessionId);
      await row
        .locator("button.ant-btn")
        .filter({ hasText: spaced(def.button) })
        .click();
      await admin.waitReasonModal(title);
      const modal = await admin.reasonModalState(title);
      if (reason !== undefined) await admin.fillReason(title, reason);
      const typed =
        reason === undefined
          ? ""
          : await admin.reasonModal(title).locator("textarea").inputValue();
      await admin.confirmReason(title);
      const request = await waitOne(
        mark,
        (item) =>
          item.method === "POST" &&
          item.path === def.path(code, member.memberId, member.sessionId),
        kind + " response",
      );
      await admin.waitReasonModalGone(title);
      const toast = await admin.visible(def.toast(member.displayName));
      const modalGone = !(await admin
        .reasonModal(title)
        .isVisible()
        .catch(() => false));
      if (await admin.drawerVisible()) {
        await admin.clickDrawerClose();
        await admin.waitDrawer(false);
      }
      return { modal, typed, request, toast, modalGone };
    };

    const runSingleVariant = async (
      kind: SingleKind,
      variant: "confirm" | "reason" | "success",
    ) => {
      await operation(
        "admin.governance." + kind + "." + variant,
        async (check) => {
          const name =
            "Gov-" +
            kind.slice(0, 5) +
            "-" +
            variant.slice(0, 3) +
            "-" +
            randomUUID().slice(0, 4);
          const reason =
            variant === "reason"
              ? "typed reason " + randomUUID()
              : variant === "success"
                ? "success reason " + randomUUID()
                : undefined;
          if (kind === "close-room" || kind === "expire-room") {
            const room =
              kind === "expire-room"
                ? await makeIdleRoom(name)
                : await makeActiveRoom(name);
            try {
              const outcome = await runRowAction(kind, room.code, reason);
              const changed = await stateChanged(kind, room.code);
              if (variant === "confirm") {
                await check(
                  "initiator-visible",
                  outcome.modal.visible &&
                    outcome.modal.title === rowDefs[kind].title(room.code) &&
                    !outcome.modal.disabled &&
                    !outcome.modal.loading &&
                    outcome.modalGone &&
                    outcome.toast,
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 &&
                    outcome.request.bearer === "same" &&
                    changed,
                );
              } else if (variant === "reason") {
                await check(
                  "initiator-visible",
                  outcome.modal.visible &&
                    outcome.typed === reason &&
                    outcome.modalGone &&
                    outcome.toast,
                );
                const audited = await until(
                  () => auditHasReason(rowDefs[kind].audit, room.code, reason!),
                  "audit reason " + kind,
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 && changed && audited === true,
                );
              } else {
                await check(
                  "initiator-visible",
                  outcome.toast &&
                    outcome.modalGone &&
                    !(await admin.rowKeys(await admin.roomsTable())).includes(
                      room.code,
                    ),
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 &&
                    outcome.request.bearer === "same" &&
                    changed,
                );
              }
            } finally {
              room.close();
            }
          } else if (kind === "clear-shared-video") {
            const room = await makeActiveRoom(name, { share: true });
            try {
              const outcome = await runRowAction(kind, room.code, reason);
              const changed = await stateChanged(kind, room.code);
              if (variant === "confirm") {
                await check(
                  "initiator-visible",
                  outcome.modal.visible &&
                    outcome.modal.title === rowDefs[kind].title(room.code) &&
                    !outcome.modal.disabled &&
                    !outcome.modal.loading &&
                    outcome.modalGone &&
                    outcome.toast,
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 &&
                    outcome.request.bearer === "same" &&
                    changed,
                );
              } else if (variant === "reason") {
                await check(
                  "initiator-visible",
                  outcome.modal.visible &&
                    outcome.typed === reason &&
                    outcome.modalGone &&
                    outcome.toast,
                );
                const audited = await until(
                  () => auditHasReason(rowDefs[kind].audit, room.code, reason!),
                  "audit reason " + kind,
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 && changed && audited === true,
                );
              } else {
                await check(
                  "initiator-visible",
                  outcome.toast && outcome.modalGone,
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 &&
                    outcome.request.bearer === "same" &&
                    changed,
                );
              }
            } finally {
              room.close();
            }
          } else {
            const room = await makeActiveRoom(name);
            try {
              const member = await memberOf(room.code);
              const outcome = await runMemberAction(
                kind,
                room.code,
                member,
                reason,
              );
              const changed = await stateChanged(kind, room.code, member);
              if (variant === "confirm") {
                await check(
                  "initiator-visible",
                  outcome.modal.visible &&
                    outcome.modal.title ===
                      memberDefs[kind].title(member.displayName) &&
                    !outcome.modal.disabled &&
                    !outcome.modal.loading &&
                    outcome.modalGone &&
                    outcome.toast,
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 &&
                    outcome.request.bearer === "same" &&
                    changed,
                );
              } else if (variant === "reason") {
                await check(
                  "initiator-visible",
                  outcome.modal.visible &&
                    outcome.typed === reason &&
                    outcome.modalGone &&
                    outcome.toast,
                );
                const targetId =
                  kind === "kick-member" ? member.memberId : member.sessionId;
                const audited = await until(
                  () =>
                    auditHasReason(memberDefs[kind].audit, targetId, reason!),
                  "audit reason " + kind,
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 && changed && audited === true,
                );
              } else {
                await check(
                  "initiator-visible",
                  outcome.toast && outcome.modalGone,
                );
                await check(
                  "server-result",
                  outcome.request.status === 200 &&
                    outcome.request.bearer === "same" &&
                    changed,
                );
              }
            } finally {
              room.close();
            }
          }
        },
      );
    };

    type BatchKind = "close" | "expire";
    const batchPath = (kind: BatchKind) => (item: AdminRequest) =>
      item.method === "POST" &&
      (kind === "close"
        ? /^\/api\/admin\/rooms\/[^/]+\/close$/.test(item.path)
        : /^\/api\/admin\/rooms\/[^/]+\/expire$/.test(item.path));
    const executeBatch = async (
      kind: BatchKind,
      codes: string[],
      reason?: string,
      options: { deleteBeforeConfirm?: string } = {},
    ): Promise<BatchOutcome> => {
      const modalTitle =
        kind === "close"
          ? "批量关闭 " + codes.length + " 个房间"
          : "批量提前过期 " + codes.length + " 个房间";
      const resultTitle =
        kind === "close" ? "批量关闭结果" : "批量提前过期结果";
      await reloadRooms();
      for (const code of codes) {
        await ensureRow(code);
        await admin.selectRoomRow(code);
      }
      await until(
        async () =>
          (await admin.page.locator(".rooms-filter-card").innerText()).includes(
            "已选 " + codes.length + " 个房间",
          ),
        "batch selection " + codes.length,
      );
      const mark = session.mark();
      await admin.batchButton(kind === "close" ? "批量关闭" : "批量过期");
      await admin.waitReasonModal(modalTitle);
      const preState = await admin.reasonModalState(modalTitle);
      if (options.deleteBeforeConfirm) {
        const deletion = await service.api(
          fixtureToken,
          "rooms/" + encodeURIComponent(options.deleteBeforeConfirm) + "/close",
          { method: "POST", body: { reason: "setup deletion before batch" } },
        );
        if (deletion.status !== 200)
          throw Error("Batch setup deletion failed: " + deletion.status);
      }
      if (reason !== undefined) await admin.fillReason(modalTitle, reason);
      const typed =
        reason === undefined
          ? ""
          : await admin
              .reasonModal(modalTitle)
              .locator("textarea")
              .inputValue();
      await admin.confirmReason(modalTitle);
      await admin.waitReasonModalGone(modalTitle);
      const requests: AdminRequest[] = await until(
        () => {
          const rows = settled(mark, batchPath(kind));
          return rows.length >= codes.length ? rows : false;
        },
        kind + " batch responses",
        10000,
      );
      await until(() => admin.modalVisible(resultTitle), "batch result modal");
      const resultText = await admin.modalTitle(resultTitle).innerText();
      return { preState, typed, requests, resultTitle, resultText };
    };
    const closeBatchResult = async (title: string) => {
      if (await admin.modalVisible(title)) await admin.closeModal(title);
    };

    try {
      await admin.openAdmin();
      await admin.login(service.username, service.password);
      await reloadRooms();

      for (const kind of [
        "close-room",
        "expire-room",
        "clear-shared-video",
        "kick-member",
        "disconnect-session",
      ] as const) {
        for (const variant of ["confirm", "reason", "success"] as const)
          await runSingleVariant(kind, variant);
      }

      for (const kind of ["close", "expire"] as const) {
        const auditAction = kind === "close" ? "close_room" : "expire_room";
        const makePair = async () => {
          if (kind === "close") {
            const a = await makeActiveRoom(
              "BatchClose-A-" + randomUUID().slice(0, 5),
            );
            const b = await makeActiveRoom(
              "BatchClose-B-" + randomUUID().slice(0, 5),
            );
            return {
              codes: [a.code, b.code],
              close: () => {
                a.close();
                b.close();
              },
            };
          }
          const a = await makeIdleRoom(
            "BatchExpire-A-" + randomUUID().slice(0, 5),
          );
          const b = await makeIdleRoom(
            "BatchExpire-B-" + randomUUID().slice(0, 5),
          );
          return {
            codes: [a.code, b.code],
            close: () => {
              a.close();
              b.close();
            },
          };
        };
        for (const variant of ["confirm", "reason", "success"] as const) {
          await operation(
            "admin.governance.batch." + kind + "-room." + variant,
            async (check) => {
              const pair = await makePair();
              try {
                const reason =
                  variant === "reason"
                    ? "batch typed reason " + randomUUID()
                    : variant === "success"
                      ? "batch success reason " + randomUUID()
                      : undefined;
                const outcome = await executeBatch(kind, pair.codes, reason);
                const gone = await Promise.all(
                  pair.codes.map(async (code) =>
                    stateChanged(
                      kind === "close" ? "close-room" : "expire-room",
                      code,
                    ),
                  ),
                );
                if (variant === "confirm") {
                  await check(
                    "initiator-visible",
                    outcome.preState.visible &&
                      outcome.preState.title ===
                        (kind === "close"
                          ? "批量关闭 2 个房间"
                          : "批量提前过期 2 个房间") &&
                      !outcome.preState.disabled &&
                      !outcome.preState.loading &&
                      outcome.resultText.includes("成功 2 个，失败 0 个。"),
                  );
                  await check(
                    "server-result",
                    outcome.requests.length === 2 &&
                      outcome.requests.every(
                        (item) => item.status === 200 && item.bearer === "same",
                      ) &&
                      gone.every(Boolean),
                  );
                } else if (variant === "reason") {
                  await check(
                    "initiator-visible",
                    outcome.preState.visible &&
                      outcome.typed === reason &&
                      outcome.resultText.includes("成功 2 个，失败 0 个。"),
                  );
                  const audited = await until(async () => {
                    const checks = await Promise.all(
                      pair.codes.map((code) =>
                        auditHasReason(auditAction, code, reason!),
                      ),
                    );
                    return checks.every(Boolean);
                  }, "batch audit reasons " + kind);
                  await check(
                    "server-result",
                    outcome.requests.length === 2 &&
                      outcome.requests.every((item) => item.status === 200) &&
                      gone.every(Boolean) &&
                      audited === true,
                  );
                } else {
                  await check(
                    "initiator-visible",
                    outcome.resultText.includes("成功 2 个，失败 0 个。") &&
                      !outcome.resultText.includes("失败原因"),
                  );
                  await check(
                    "server-result",
                    outcome.requests.length === 2 &&
                      outcome.requests.every(
                        (item) => item.status === 200 && item.bearer === "same",
                      ) &&
                      gone.every(Boolean),
                  );
                }
                await closeBatchResult(outcome.resultTitle);
              } finally {
                pair.close();
              }
            },
          );
        }
        await operation(
          "admin.governance.batch." + kind + "-room.partial-failure",
          async (check) => {
            const pair = await makePair();
            try {
              let deleteBeforeConfirm: string | undefined;
              if (kind === "close") deleteBeforeConfirm = pair.codes[1];
              // For expire, both fixtures exist as created; make the second one
              // active again is not possible after closing, so create a dedicated
              // active fixture for the failure side.
              let extraActive:
                Awaited<ReturnType<typeof makeActiveRoom>> | undefined;
              if (kind === "expire") {
                extraActive = await makeActiveRoom(
                  "BatchExpire-Active-" + randomUUID().slice(0, 5),
                );
              }
              const codes =
                kind === "expire" && extraActive
                  ? [pair.codes[0]!, extraActive.code]
                  : pair.codes;
              const outcome = await executeBatch(
                kind,
                codes,
                "partial failure reason",
                {
                  deleteBeforeConfirm,
                },
              );
              try {
                const statuses = outcome.requests
                  .map((item) => item.status)
                  .sort();
                const expectedStatuses =
                  kind === "close" ? [200, 404] : [200, 409];
                const resultOk =
                  outcome.resultText.includes("成功 1 个，失败 1 个。") &&
                  outcome.resultText.includes(codes[1]!) &&
                  (await admin.modalVisible(outcome.resultTitle));
                const serverOk =
                  JSON.stringify(statuses) ===
                    JSON.stringify(expectedStatuses) &&
                  (await stateChanged(
                    kind === "close" ? "close-room" : "expire-room",
                    codes[0]!,
                  )) &&
                  (kind === "close" ||
                    !(await stateChanged("expire-room", codes[1]!)));
                await check("initiator-visible", resultOk);
                await check("server-result", serverOk);
              } finally {
                await closeBatchResult(outcome.resultTitle);
                extraActive?.close();
              }
            } finally {
              pair.close();
            }
          },
        );
      }

      await operation("admin.governance.batch.result.close", async (check) => {
        const pair = await makePairForClose();
        try {
          const outcome = await executeBatch(
            "close",
            pair.codes,
            "result close reason",
          );
          await check(
            "initiator-visible",
            await admin.modalVisible(outcome.resultTitle),
          );
          const mark = session.mark();
          const started = performance.now();
          await admin.closeBatchResult(outcome.resultTitle);
          await until(
            async () => !(await admin.modalVisible(outcome.resultTitle)),
            "batch result modal closed",
          );
          await delay(STABILITY_MS + 100);
          const elapsed = performance.now() - started;
          const repeats = session.started(mark, batchPath("close"));
          await check(
            "stability-window",
            elapsed >= STABILITY_MS &&
              !(await admin.modalVisible(outcome.resultTitle)),
          );
          await check(
            "no-repeat",
            repeats.length === 0 &&
              !(await admin.modalVisible(outcome.resultTitle)),
          );
        } finally {
          pair.close();
        }
      });

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F042" &&
              !item.operationKey.endsWith(".cancel"),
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

    async function makePairForClose() {
      const a = await makeActiveRoom(
        "ResultClose-A-" + randomUUID().slice(0, 5),
      );
      const b = await makeActiveRoom(
        "ResultClose-B-" + randomUUID().slice(0, 5),
      );
      return {
        codes: [a.code, b.code],
        close: () => {
          a.close();
          b.close();
        },
      };
    }
  },
};
