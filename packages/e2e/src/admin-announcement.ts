import { withStaleAnnouncement } from "./admin-race.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { until } from "../../../bench/spike/runtime.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import { auditList } from "./admin-fixtures.js";
import { AdminPage } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";

const STABILITY_MS = 1000;
const isAnnouncementGet = (request: AdminRequest) =>
  request.method === "GET" && request.path === "/api/admin/announcement";
const isAnnouncementWrite = (request: AdminRequest) =>
  request.method === "POST" && request.path === "/api/admin/announcement";
const isWithdraw = (request: AdminRequest) =>
  request.method === "POST" &&
  request.path === "/api/admin/announcement/withdraw";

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

type StoredAnnouncement = {
  id: string;
  level: "info" | "warning";
  message: string;
  scheduledAt: number | null;
  expiresAt: number;
};

export const adminAnnouncement: Scenario = {
  id: "admin-announcement",
  sensitive: true,
  async execute(run, output, metadata) {
    const service = await prepareAdminServer(run, output, {
      sessionTtlMs: 3_600_000,
      announcementPollIntervalMs: 300,
    });
    await service.start();
    const fixtureToken = await service.apiLogin();
    const session = await launchAdminSession(run, output, service, metadata);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-announcement");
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
    const getCurrent = async (): Promise<StoredAnnouncement | null> => {
      const response = await service.api(fixtureToken, "announcement");
      if (response.status !== 200)
        throw Error("Fixture announcement read failed");
      return (
        (
          response.data as
            { announcement?: StoredAnnouncement | null } | undefined
        )?.announcement ?? null
      );
    };
    const clearAnnouncement = async () => {
      if ((await getCurrent()) !== null) {
        const response = await service.api(
          fixtureToken,
          "announcement/withdraw",
          { method: "POST", body: { reason: "fixture setup clear" } },
        );
        if (response.status !== 200) throw Error("Fixture clear failed");
      }
      await until(
        async () => (await getCurrent()) === null,
        "announcement cleared",
      );
    };
    const setupAnnouncement = async (message: string) => {
      await clearAnnouncement();
      const response = await service.api(fixtureToken, "announcement", {
        method: "POST",
        body: {
          level: "info",
          message,
          expiresAt: Date.now() + 3_600_000,
        },
      });
      if (response.status !== 200)
        throw Error("Fixture announcement setup failed: " + response.status);
      const announcement = (
        response.data as { announcement?: StoredAnnouncement } | undefined
      )?.announcement;
      if (!announcement) throw Error("Fixture announcement missing");
      return announcement;
    };
    const resetAnnouncementPage = async () => {
      await admin.page.goto(service.adminUrl + "announcement", {
        waitUntil: "domcontentloaded",
      });
      await admin.waitPath("/admin-next/announcement");
      await admin.waitNav("announcement");
      await until(
        async () =>
          (await admin.page
            .locator(".ant-card")
            .filter({ hasText: "当前公告" })
            .count()) > 0,
        "announcement page ready",
      );
    };
    const auditRecords = async (query: Record<string, string | number>) =>
      (
        await auditList(service, fixtureToken, {
          pageSize: 20,
          ...query,
        })
      ).items;
    const auditForPublish = async (id: string) =>
      until(async () => {
        const items = await auditRecords({
          action: "publish_announcement",
          targetId: id,
        });
        return items.find((item) => item.result === "ok");
      }, "publish audit " + id);
    const auditForWithdrawReason = async (reason: string) =>
      until(async () => {
        const items = await auditRecords({ action: "withdraw_announcement" });
        return items.find(
          (item) =>
            item.result === "ok" &&
            (item.reason === reason || item.request?.reason === reason),
        );
      }, "withdraw audit reason");
    const waitUiMessage = async (message: string) =>
      until(
        async () => (await admin.announcementText()).includes(message),
        "announcement UI " + message,
      );
    const fillForm = async (options: {
      message: string;
      level?: "info" | "warning";
      expiresAt?: number;
      scheduledAt?: number;
    }) => {
      if (options.level) await admin.selectAnnouncementLevel(options.level);
      if (options.message !== "")
        await admin.fillAnnouncementMessage(options.message);
      else await admin.fillAnnouncementMessage("");
      if (options.scheduledAt !== undefined)
        await admin.fillAnnouncementDate(
          "scheduled",
          pickerFormat(options.scheduledAt),
        );
      if (options.expiresAt !== undefined)
        await admin.fillAnnouncementDate(
          "expires",
          pickerFormat(options.expiresAt),
        );
    };
    const expire = () => Math.floor(Date.now() / 1000) * 1000 + 3_600_000;
    const overLimit = () => {
      const date = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      date.setHours(23, 59, 59, 0);
      return date.getTime();
    };
    const refresh = () => admin.refreshButton().click();
    const race = (
      oldId: string,
      change: () => Promise<AdminRequest>,
      visible: () => Promise<boolean>,
    ) =>
      withStaleAnnouncement(
        session,
        oldId,
        refresh,
        change,
        visible,
        STABILITY_MS,
      );

    try {
      await admin.openAdmin();
      await admin.login(service.username, service.password);
      await resetAnnouncementPage();

      await operation("admin.announcement.poll", async (check) => {
        await clearAnnouncement();
        await resetAnnouncementPage();
        await admin.visible("当前没有公告");
        const message = "polled change " + randomUUID();
        const mark = session.mark();
        const changedAt = performance.now();
        const response = await service.api(fixtureToken, "announcement", {
          method: "POST",
          body: {
            level: "info",
            message,
            expiresAt: Date.now() + 3_600_000,
          },
        });
        if (response.status !== 200) throw Error("Poll change setup failed");
        const id = (
          response.data as { announcement?: StoredAnnouncement } | undefined
        )?.announcement?.id;
        if (!id) throw Error("Poll change id missing");

        const poll = await until(
          () =>
            settled(
              mark,
              (item) =>
                isAnnouncementGet(item) &&
                item.status === 200 &&
                item.at >= changedAt,
            ).at(-1),
          "announcement fixed poll",
          22000,
        );
        await waitUiMessage(message);
        const fixedPollVisible =
          (await admin.isVisible(message)) &&
          (await admin.announcementText()).includes(message);

        const nextMessage = "poll stale race " + randomUUID();
        await race(
          id,
          async () => {
            const response = await service.api(fixtureToken, "announcement", {
              method: "POST",
              body: {
                level: "info",
                message: nextMessage,
                expiresAt: Date.now() + 3_600_000,
              },
            });
            if (response.status !== 200)
              throw Error("Poll race publish failed");
            const freshMark = session.mark();
            await refresh();
            const fresh = await waitOne(
              freshMark,
              (item) => isAnnouncementGet(item) && item.status === 200,
              "fresh announcement GET",
            );
            await waitUiMessage(nextMessage);
            return fresh;
          },
          async () => {
            const text = await admin.announcementText();
            return text.includes(nextMessage) && !text.includes(message);
          },
        );
        const state = await getCurrent();
        await check(
          "initiator-visible",
          fixedPollVisible && (await admin.isVisible(nextMessage)),
        );
        await check(
          "server-result",
          poll.status === 200 &&
            poll.bearer === "same" &&
            !!state?.id &&
            state.id !== id &&
            state.message === nextMessage,
        );
      });

      await operation("admin.announcement.publish.confirm", async (check) => {
        await clearAnnouncement();
        await resetAnnouncementPage();
        const message = "publish confirm " + randomUUID();
        await fillForm({ message, expiresAt: expire() });
        const mark = session.mark();
        await admin.submitAnnouncementForm();
        await until(
          async () => (await admin.announcementConfirmState(false)).visible,
          "publish confirm modal",
        );
        const confirm = await admin.announcementConfirmState(false);
        await check(
          "initiator-visible",
          confirm.visible &&
            confirm.text.includes("发布公告？") &&
            confirm.text.includes(message) &&
            confirm.okText.includes("确认发布") &&
            confirm.cancelVisible,
        );
        await admin.confirmAnnouncement(false);
        const request = await waitOne(
          mark,
          (item) => isAnnouncementWrite(item) && item.status !== undefined,
          "publish confirm response",
        );
        await until(
          async () =>
            !(await admin
              .announcementConfirmModal(false)
              .isVisible()
              .catch(() => false)),
          "publish confirm closed",
        );
        await waitUiMessage(message);
        const state = await getCurrent();

        await check(
          "server-result",
          request.status === 200 &&
            request.bearer === "same" &&
            state?.message === message &&
            state.level === "info",
        );
      });

      await operation("admin.announcement.publish.success", async (check) => {
        await clearAnnouncement();
        await resetAnnouncementPage();
        const message = "publish success " + randomUUID();
        await fillForm({ message, expiresAt: expire() });
        const mark = session.mark();
        await admin.submitAnnouncementForm();
        await until(
          async () => (await admin.announcementConfirmState(false)).visible,
          "publish success confirm",
        );
        await admin.confirmAnnouncement(false);
        const request = await waitOne(
          mark,
          (item) => isAnnouncementWrite(item) && item.status !== undefined,
          "publish success response",
        );
        const toast = await admin.visible("公告已发布，各节点约 15 秒内推送。");
        await waitUiMessage(message);
        const state = await getCurrent();

        await check(
          "initiator-visible",
          toast && (await admin.announcementText()).includes(message),
        );
        await check(
          "server-result",
          request.status === 200 &&
            request.bearer === "same" &&
            state?.message === message &&
            state.id !== "",
        );
      });

      const publishVariant = async (
        key: string,
        options: {
          level: "info" | "warning";
          withSchedule: boolean;
        },
      ) => {
        await operation("admin.announcement." + key, async (check) => {
          await clearAnnouncement();
          await resetAnnouncementPage();
          const message = key + " " + randomUUID();
          const scheduledAt = options.withSchedule
            ? Math.floor(Date.now() / 1000) * 1000 + 7_200_000
            : undefined;
          const expiresAt = expire();
          await fillForm({
            message,
            level: options.level,
            expiresAt,
            scheduledAt,
          });
          const mark = session.mark();
          await admin.submitAnnouncementForm();
          await until(
            async () => (await admin.announcementConfirmState(false)).visible,
            "publish variant confirm " + key,
          );
          await admin.confirmAnnouncement(false);
          const request = await waitOne(
            mark,
            (item) => isAnnouncementWrite(item) && item.status !== undefined,
            "publish variant response " + key,
          );
          await until(
            async () =>
              !(await admin
                .announcementConfirmModal(false)
                .isVisible()
                .catch(() => false)),
            "publish variant modal closed",
          );
          await waitUiMessage(message);
          const state = await getCurrent();
          if (!state) throw Error("Published announcement missing");

          const audit = await auditForPublish(state.id);
          const requestRecord = audit.request ?? {};
          const ui = await admin.announcementText();
          const expectedTag = options.level === "warning" ? "警告" : "通知";
          const expectedSchedule =
            scheduledAt === undefined ? null : scheduledAt;
          await check(
            "initiator-visible",
            ui.includes(message) &&
              ui.includes(expectedTag) &&
              (await admin.announcementTimeMatches(
                "计划时间",
                expectedSchedule,
              )) &&
              (await admin.announcementTimeMatches("到期时间", expiresAt)),
          );
          await check(
            "server-result",
            request.status === 200 &&
              request.bearer === "same" &&
              state.message === message &&
              state.level === options.level &&
              state.scheduledAt === expectedSchedule &&
              // GET reconstructs expiry from remaining TTL across separate clock reads.
              // Compare at the picker's precision. The audit below retains the exact input.
              Math.floor(state.expiresAt / 1000) === expiresAt / 1000 &&
              requestRecord.level === options.level &&
              requestRecord.message === message &&
              requestRecord.scheduledAt === expectedSchedule &&
              requestRecord.expiresAt === expiresAt,
          );
        });
      };
      await publishVariant("publish.info", {
        level: "info",
        withSchedule: false,
      });
      await publishVariant("publish.warning", {
        level: "warning",
        withSchedule: false,
      });
      await publishVariant("publish.with-schedule", {
        level: "info",
        withSchedule: true,
      });
      await publishVariant("publish.without-schedule", {
        level: "info",
        withSchedule: false,
      });

      for (const variant of ["confirm", "success"] as const) {
        await operation(
          "admin.announcement.replace." + variant,
          async (check) => {
            const previous = await setupAnnouncement(
              "existing before replace " + randomUUID(),
            );
            await resetAnnouncementPage();
            await waitUiMessage(previous.message);
            const message = "replace " + variant + " " + randomUUID();
            await fillForm({ message, expiresAt: expire() });
            const perform = async () => {
              const mark = session.mark();
              await admin.submitAnnouncementForm();
              await until(
                async () =>
                  (await admin.announcementConfirmState(true)).visible,
                "replace confirm modal",
              );
              const confirm = await admin.announcementConfirmState(true);
              await admin.confirmAnnouncement(true);
              const request = await waitOne(
                mark,
                (item) =>
                  isAnnouncementWrite(item) && item.status !== undefined,
                "replace response " + variant,
              );
              const toast = await admin.visible(
                "公告已发布，各节点约 15 秒内推送。",
              );
              await until(
                async () =>
                  !(await admin
                    .announcementConfirmModal(true)
                    .isVisible()
                    .catch(() => false)),
                "replace modal closed",
              );
              await waitUiMessage(message);
              const ui = await admin.announcementText();
              const state = await getCurrent();

              await check(
                "initiator-visible",
                variant === "confirm"
                  ? confirm.visible &&
                      confirm.text.includes("替换当前公告？") &&
                      confirm.text.includes(message) &&
                      confirm.okText.includes("发布并替换") &&
                      ui.includes(message) &&
                      !ui.includes(previous.message)
                  : toast &&
                      ui.includes(message) &&
                      !ui.includes(previous.message),
              );
              await check(
                "server-result",
                request.status === 200 &&
                  request.bearer === "same" &&
                  state !== null &&
                  state.id !== previous.id &&
                  state.message === message,
              );
              return request;
            };
            if (variant === "success")
              await race(previous.id, perform, async () => {
                const text = await admin.announcementText();
                return (
                  text.includes(message) && !text.includes(previous.message)
                );
              });
            else await perform();
          },
        );
      }

      for (const variant of ["confirm", "success", "reason"] as const) {
        await operation(
          "admin.announcement.withdraw." + variant,
          async (check) => {
            const existing = await setupAnnouncement(
              "existing before withdraw " + randomUUID(),
            );
            await resetAnnouncementPage();
            await waitUiMessage(existing.message);
            const perform = async () => {
              const mark = session.mark();
              await admin.clickWithdrawAnnouncement();
              await admin.waitReasonModal("撤回当前公告");
              const modal = await admin.reasonModalState("撤回当前公告");
              const typedReason =
                variant === "reason"
                  ? "withdraw typed reason " + randomUUID()
                  : variant === "success"
                    ? "withdraw success reason"
                    : undefined;
              if (typedReason !== undefined)
                await admin.fillReason("撤回当前公告", typedReason);
              const filled =
                typedReason === undefined
                  ? modal
                  : await admin.reasonModalState("撤回当前公告");
              await admin.confirmReason("撤回当前公告");
              const request = await waitOne(
                mark,
                (item) => isWithdraw(item) && item.status !== undefined,
                "withdraw response " + variant,
              );
              const toast = await admin.visible("公告已撤回。");
              await admin.waitReasonModalGone("撤回当前公告");
              await admin.visible("当前没有公告");
              const state = await getCurrent();
              const audit =
                variant === "reason"
                  ? await auditForWithdrawReason(typedReason!)
                  : undefined;
              await check(
                "initiator-visible",
                modal.visible &&
                  modal.title === "撤回当前公告" &&
                  (typedReason === undefined ||
                    filled.reason === typedReason) &&
                  toast &&
                  (await admin.isVisible("当前没有公告")),
              );
              await check(
                "server-result",
                request.status === 200 &&
                  request.bearer === "same" &&
                  state === null &&
                  (variant !== "reason" ||
                    (audit !== undefined &&
                      (audit.reason === typedReason ||
                        audit.request?.reason === typedReason))),
              );
              return request;
            };
            if (variant === "success")
              await race(existing.id, perform, () =>
                admin.isVisible("当前没有公告"),
              );
            else await perform();
          },
        );
      }

      await operation("admin.announcement.publish.cancel", async (check) => {
        await clearAnnouncement();
        await resetAnnouncementPage();
        const message = "publish cancel " + randomUUID();
        await fillForm({ message, expiresAt: expire() });
        const mark = session.mark();
        const started = performance.now();
        await admin.submitAnnouncementForm();
        await until(
          async () => (await admin.announcementConfirmState(false)).visible,
          "publish cancel modal",
        );
        const confirm = await admin.announcementConfirmState(false);
        await admin.cancelAnnouncement(false);
        await delay(STABILITY_MS + 100);
        const elapsed = performance.now() - started;
        const writes = session.started(mark, isAnnouncementWrite);
        const state = await getCurrent();
        await check(
          "initiator-visible",
          confirm.visible &&
            confirm.text.includes("发布公告？") &&
            confirm.text.includes(message) &&
            !(await admin
              .announcementConfirmModal(false)
              .isVisible()
              .catch(() => false)) &&
            (await admin.isVisible("当前没有公告")),
        );
        await check(
          "stability-window",
          elapsed >= STABILITY_MS &&
            writes.length === 0 &&
            state === null &&
            (await admin.isVisible("当前没有公告")),
        );
      });

      await operation("admin.announcement.replace.cancel", async (check) => {
        const existing = await setupAnnouncement(
          "existing before replace cancel " + randomUUID(),
        );
        await resetAnnouncementPage();
        await waitUiMessage(existing.message);
        const message = "replacement cancelled " + randomUUID();
        await fillForm({ message, expiresAt: expire() });
        const mark = session.mark();
        const started = performance.now();
        await admin.submitAnnouncementForm();
        await until(
          async () => (await admin.announcementConfirmState(true)).visible,
          "replace cancel modal",
        );
        const confirm = await admin.announcementConfirmState(true);
        await admin.cancelAnnouncement(true);
        await delay(STABILITY_MS + 100);
        const elapsed = performance.now() - started;
        const writes = session.started(mark, isAnnouncementWrite);
        const state = await getCurrent();
        const ui = await admin.announcementText();
        await check(
          "initiator-visible",
          confirm.visible &&
            confirm.text.includes("替换当前公告？") &&
            confirm.text.includes(message) &&
            !(await admin
              .announcementConfirmModal(true)
              .isVisible()
              .catch(() => false)) &&
            ui.includes(existing.message) &&
            !ui.includes(message),
        );
        await check(
          "stability-window",
          elapsed >= STABILITY_MS &&
            writes.length === 0 &&
            state?.id === existing.id &&
            state.message === existing.message,
        );
      });

      await operation("admin.announcement.withdraw.cancel", async (check) => {
        const existing = await setupAnnouncement(
          "existing before withdraw cancel " + randomUUID(),
        );
        await resetAnnouncementPage();
        await waitUiMessage(existing.message);
        const mark = session.mark();
        const started = performance.now();
        await admin.clickWithdrawAnnouncement();
        await admin.waitReasonModal("撤回当前公告");
        await admin.fillReason("撤回当前公告", "typed then cancelled");
        const modal = await admin.reasonModalState("撤回当前公告");
        await admin.cancelReason("撤回当前公告");
        await admin.waitReasonModalGone("撤回当前公告");
        await delay(STABILITY_MS + 100);
        const elapsed = performance.now() - started;
        const writes = session.started(mark, isWithdraw);
        const state = await getCurrent();
        const ui = await admin.announcementText();
        await check(
          "initiator-visible",
          modal.visible &&
            modal.title === "撤回当前公告" &&
            modal.reason === "typed then cancelled" &&
            !(await admin
              .reasonModal("撤回当前公告")
              .isVisible()
              .catch(() => false)) &&
            ui.includes(existing.message),
        );
        await check(
          "stability-window",
          elapsed >= STABILITY_MS &&
            writes.length === 0 &&
            state?.id === existing.id &&
            state.message === existing.message,
        );
      });

      const rejects: Array<{
        key: string;
        message: string;
        expiresAt?: number;
        error: string;
      }> = [
        {
          key: "reject.empty",
          message: "",
          expiresAt: expire(),
          error: "请填写公告内容",
        },
        {
          key: "reject.missing-expiry",
          message: "missing expiry " + randomUUID(),
          error: "请选择到期时间",
        },
        {
          key: "reject.past-expiry",
          message: "past expiry " + randomUUID(),
          expiresAt: Math.floor((Date.now() - 300_000) / 1000) * 1000,
          error: "到期时间必须晚于现在",
        },
        {
          key: "reject.over-limit",
          message: "over limit " + randomUUID(),
          expiresAt: overLimit(),
          error: "到期时间不能超过 30 天",
        },
      ];
      for (const reject of rejects) {
        await operation("admin.announcement." + reject.key, async (check) => {
          await clearAnnouncement();
          await resetAnnouncementPage();
          await fillForm({
            message: reject.message,
            expiresAt: reject.expiresAt,
          });
          const mark = session.mark();
          const started = performance.now();
          await admin.submitAnnouncementForm();
          const errors: string[] = await until(async () => {
            const value = await admin.validationErrors();
            return value.length > 0 ? value : false;
          }, "validation errors " + reject.key);
          await delay(STABILITY_MS + 100);
          const elapsed = performance.now() - started;
          const writes = session.started(mark, isAnnouncementWrite);
          const state = await getCurrent();
          const stillErrors = await admin.validationErrors();
          await check(
            "initiator-visible",
            errors.some((text) => text.includes(reject.error)) &&
              !(await admin
                .announcementConfirmModal(false)
                .isVisible()
                .catch(() => false)) &&
              stillErrors.some((text) => text.includes(reject.error)),
          );
          await check(
            "stability-window",
            elapsed >= STABILITY_MS &&
              writes.length === 0 &&
              state === null &&
              !(await admin
                .announcementConfirmModal(false)
                .isVisible()
                .catch(() => false)),
          );
        });
      }

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F045" &&
              item.operationKey.startsWith("admin.announcement."),
          )
          .map((item) => item.operationKey),
      );
    } finally {
      await ops.save();
      await output.json("admin", {
        requests: session.requests,
        tokenCaptured: session.token.length > 0,
      });
      await service.saveEvents();
      if (!session.page.isClosed()) await output.capture(session.page, "admin");
    }
  },
};
