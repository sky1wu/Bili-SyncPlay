import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright-core";
import { until } from "../../../bench/spike/runtime.mjs";
import { sampleClip } from "../../../bench/spike/clip.mjs";
import { launchAdminSession, type AdminRequest } from "./admin-browser.js";
import { createAdminExtensionLab } from "./admin-extension.js";
import { SEED_SERVER_OPTIONS } from "./admin-fixtures.js";
import { AdminPage } from "./admin-page.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";
import { BilibiliPage, routeSite, videos } from "./site.js";

const STABILITY_MS = 1000;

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

type BannerState = {
  present: boolean;
  visible: boolean;
  message: string;
  meta: string;
  parentIsBody: boolean;
  inFullscreen: boolean;
  messageWidth: number;
  messageHeight: number;
};

async function pageBanner(page: Page): Promise<BannerState> {
  return page.evaluate(() => {
    for (const host of Array.from(document.querySelectorAll("*"))) {
      const shadow = host.shadowRoot;
      if (!shadow) continue;
      const bar = shadow.querySelector(".announcement");
      if (!bar) continue;
      const message = bar.querySelector(".announcement-message");
      const meta = bar.querySelector(".announcement-meta");
      const barStyle = getComputedStyle(bar);
      const barRect = bar.getBoundingClientRect();
      const messageStyle = message ? getComputedStyle(message) : null;
      const messageRect = message?.getBoundingClientRect();
      const barVisible =
        !(bar as HTMLElement).hidden &&
        barStyle.display !== "none" &&
        barStyle.visibility !== "hidden" &&
        barStyle.visibility !== "collapse" &&
        Number(barStyle.opacity) !== 0 &&
        barRect.width >= 1 &&
        barRect.height >= 1 &&
        (typeof bar.checkVisibility !== "function" ||
          bar.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
          }));
      const messageVisible =
        !!message &&
        !!messageStyle &&
        !(message as HTMLElement).hidden &&
        messageStyle.display !== "none" &&
        messageStyle.visibility !== "hidden" &&
        messageStyle.visibility !== "collapse" &&
        Number(messageStyle.opacity) !== 0 &&
        !!messageRect &&
        messageRect.width >= 20 &&
        messageRect.height >= 10 &&
        (typeof message.checkVisibility !== "function" ||
          message.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
          }));
      return {
        present: true,
        visible:
          barVisible &&
          messageVisible &&
          (message?.textContent?.trim().length ?? 0) > 0,
        message: message?.textContent ?? "",
        meta:
          meta && (meta as HTMLElement).hidden === false
            ? (meta.textContent ?? "")
            : "",
        parentIsBody: host.parentElement === document.body,
        inFullscreen:
          document.fullscreenElement !== null &&
          host.parentElement === document.fullscreenElement,
        messageWidth: messageRect?.width ?? 0,
        messageHeight: messageRect?.height ?? 0,
      };
    }
    return {
      present: false,
      visible: false,
      message: "",
      meta: "",
      parentIsBody: false,
      inFullscreen: false,
      messageWidth: 0,
      messageHeight: 0,
    };
  });
}

export const announcementClients: Scenario = {
  id: "announcement-clients",
  sensitive: true,
  async execute(run, output, metadata) {
    const lab = await createAdminExtensionLab(run, output, metadata, {
      ...SEED_SERVER_OPTIONS,
      announcementPollIntervalMs: 200,
    });
    const second = await lab.addClient();
    const clip = await sampleClip(run.runtime, 30);
    await routeSite(lab.client.context, clip, lab.network.url);
    await routeSite(second.context, clip, lab.network.url);
    const room = await lab.joinRoom({ ownerName: "AnnOwner" });
    const invite = room.code + ":" + room.identity.joinToken;
    const joinSecond = await second.open(lab.network.url);
    await joinSecond.join(invite);
    await until(async () => {
      const view = await joinSecond.view();
      return view.joined && view.connected && view.members.length >= 3;
    }, "second extension joined");
    await joinSecond.close();
    const page1 = lab.client.page;
    const page2 = second.page;
    await new BilibiliPage(page1).open(videos[0]);
    await new BilibiliPage(page2).open(videos[0]);
    let popup1 = await lab.openPopup();
    const popup2 = await second.open(lab.network.url);
    await until(async () => {
      const view = await popup1.view();
      return view.joined && view.connected;
    }, "popup1 joined");
    await until(async () => {
      const view = await popup2.view();
      return view.joined && view.connected;
    }, "popup2 joined");

    const adminSession = await launchAdminSession(
      run,
      output,
      lab.service,
      metadata,
    );
    const admin = new AdminPage(adminSession);
    const ops = operations(run, output, metadata, "announcement-clients");
    const { operation } = ops;
    const settled = (
      mark: number,
      predicate: (item: AdminRequest) => boolean,
    ) =>
      adminSession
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
      const response = await lab.service.api(lab.fixtureToken, "announcement");
      if (response.status !== 200) throw Error("Announcement read failed");
      return (
        (
          response.data as
            { announcement?: StoredAnnouncement | null } | undefined
        )?.announcement ?? null
      );
    };
    const clearViaApi = async () => {
      if ((await getCurrent()) !== null) {
        const response = await lab.service.api(
          lab.fixtureToken,
          "announcement/withdraw",
          { method: "POST", body: { reason: "fixture clear" } },
        );
        if (response.status !== 200) throw Error("Fixture withdraw failed");
      }
      await until(async () => (await getCurrent()) === null, "cleared");
    };
    const publishViaApi = async (
      level: "info" | "warning",
      message: string,
      expiresAt: number,
    ) => {
      await clearViaApi();
      const response = await lab.service.api(lab.fixtureToken, "announcement", {
        method: "POST",
        body: { level, message, expiresAt },
      });
      if (response.status !== 200)
        throw Error("Fixture publish failed: " + response.status);
      return (response.data as { announcement: StoredAnnouncement })
        .announcement;
    };
    const adminRefresh = async () => {
      await admin.refreshButton().click();
    };
    const waitAdminMessage = (message: string) =>
      until(
        async () => (await admin.announcementText()).includes(message),
        "admin UI message " + message,
      );
    const resetAdminEmpty = async () => {
      await clearViaApi();
      await adminRefresh();
      await admin.visible("当前没有公告");
    };
    const uiPublish = async (options: {
      level: "info" | "warning";
      message: string;
      expiresAt: number;
    }) => {
      const existing = await getCurrent();
      await admin.selectAnnouncementLevel(options.level);
      await admin.fillAnnouncementMessage(options.message);
      await admin.fillAnnouncementDate(
        "expires",
        pickerFormat(options.expiresAt),
      );
      const mark = adminSession.mark();
      await admin.submitAnnouncementForm();
      const replace = existing !== null;
      await until(
        async () => (await admin.announcementConfirmState(replace)).visible,
        "admin confirm modal",
      );
      await admin.confirmAnnouncement(replace);
      const request = await waitOne(
        mark,
        (item) =>
          item.method === "POST" &&
          item.path === "/api/admin/announcement" &&
          item.status !== undefined,
        "admin publish response",
      );
      await until(
        async () =>
          !(await admin
            .announcementConfirmModal(replace)
            .isVisible()
            .catch(() => false)),
        "admin publish modal closed",
      );
      await waitAdminMessage(options.message);
      return { request, replace };
    };
    const uiWithdraw = async (reason?: string) => {
      const mark = adminSession.mark();
      await admin.clickWithdrawAnnouncement();
      await admin.waitReasonModal("撤回当前公告");
      if (reason !== undefined) await admin.fillReason("撤回当前公告", reason);
      await admin.confirmReason("撤回当前公告");
      const request = await waitOne(
        mark,
        (item) =>
          item.method === "POST" &&
          item.path === "/api/admin/announcement/withdraw" &&
          item.status !== undefined,
        "admin withdraw response",
      );
      await admin.waitReasonModalGone("撤回当前公告");
      await admin.visible("当前没有公告");
      return request;
    };
    const waitPopup = async (
      popup: typeof popup1,
      options: { message: string; level: "info" | "warning" },
    ) =>
      until(async () => {
        const banner = await popup.announcement();
        return banner.visible &&
          banner.message === options.message &&
          (options.level === "warning" ? banner.warning : banner.info)
          ? banner
          : false;
      }, "popup announcement " + options.message);
    const waitPopupHidden = (popup: typeof popup1) =>
      until(
        async () => !(await popup.announcement()).visible,
        "popup announcement hidden",
      );
    const waitPage = async (
      page: Page,
      message: string | null,
      timeout = 8000,
    ) =>
      until(
        async () => {
          const banner = await pageBanner(page);
          return message === null
            ? !banner.visible
            : banner.visible && banner.message === message
              ? banner
              : false;
        },
        message === null ? "page banner hidden" : "page banner " + message,
        timeout,
      );
    const waitBadge = (popup: typeof popup1, expected: string) =>
      until(
        async () => (await popup.badgeText()) === expected,
        "badge " + expected,
      );

    try {
      await admin.openAdmin();
      await admin.login(lab.service.username, lab.service.password);
      await admin.clickMenu("announcement");
      await admin.waitNav("announcement");
      await resetAdminEmpty();

      await operation("announcement.observe.info", async (check) => {
        const message = "info announcement " + randomUUID();
        const { request } = await uiPublish({
          level: "info",
          message,
          expiresAt: Date.now() + 3_600_000,
        });
        const banner = await waitPopup(popup1, { message, level: "info" });
        await waitBadge(popup1, "!");
        const color = await popup1.badgeColor();
        await waitPopup(popup2, { message, level: "info" });
        await waitPage(page1, null);
        await check(
          "initiator-visible",
          request.status === 200 &&
            (await admin.announcementText()).includes(message),
        );
        await check(
          "peer-result",
          banner.visible &&
            banner.info &&
            !banner.warning &&
            color.toLowerCase() === "#2563eb" &&
            (await popup1.badgeText()) === "!" &&
            !(await pageBanner(page1)).visible &&
            (await popup2.announcement()).message === message,
        );
      });

      await operation("announcement.observe.warning", async (check) => {
        await resetAdminEmpty();
        await waitPopupHidden(popup1);
        const message = "warning announcement " + randomUUID();
        const { request } = await uiPublish({
          level: "warning",
          message,
          expiresAt: Date.now() + 3_600_000,
        });
        const banner = await waitPopup(popup1, { message, level: "warning" });
        await waitBadge(popup1, "!");
        const color = await popup1.badgeColor();
        const bodyBanner = await waitPage(page1, message);
        await page1.locator("#full").click();
        await page1.waitForFunction(
          () =>
            document.fullscreenElement ===
            document.querySelector(".bpx-player-container"),
        );
        const fullBanner = await until(async () => {
          const state = await pageBanner(page1);
          return state.visible &&
            state.inFullscreen &&
            state.message === message
            ? state
            : false;
        }, "warning banner follows fullscreen");
        await page1.locator("#exit").click();
        await page1.waitForFunction(() => document.fullscreenElement === null);
        const restored = await until(async () => {
          const state = await pageBanner(page1);
          return state.visible &&
            state.parentIsBody &&
            state.message === message
            ? state
            : false;
        }, "warning banner restored to body");
        // Entering fullscreen can close the browser action popup; reopen it
        // before later operations inspect the popup entry point again.
        await popup1.close().catch(() => undefined);
        popup1 = await lab.openPopup();
        await until(
          async () => (await popup1.view()).connected,
          "popup reopened after fullscreen",
        );
        await check(
          "initiator-visible",
          request.status === 200 &&
            (await admin.announcementText()).includes(message) &&
            (await admin.announcementText()).includes("警告"),
        );
        await check(
          "peer-result",
          banner.visible &&
            banner.warning &&
            !banner.info &&
            color.toLowerCase() === "#ea580c" &&
            bodyBanner.visible &&
            bodyBanner.parentIsBody &&
            fullBanner.visible &&
            fullBanner.inFullscreen &&
            restored.visible &&
            restored.parentIsBody,
        );
      });

      await operation("announcement.observe.replace", async (check) => {
        const oldMessage = "replace old " + randomUUID();
        const old = await publishViaApi(
          "warning",
          oldMessage,
          Date.now() + 3_600_000,
        );
        await adminRefresh();
        await waitAdminMessage(oldMessage);
        await waitPopup(popup1, { message: oldMessage, level: "warning" });
        await waitPage(page1, oldMessage);
        const message = "replace new " + randomUUID();
        const { request, replace } = await uiPublish({
          level: "info",
          message,
          expiresAt: Date.now() + 3_600_000,
        });
        const banner = await waitPopup(popup1, { message, level: "info" });
        await waitPage(page1, null);
        await waitBadge(popup1, "!");
        const color = await popup1.badgeColor();
        const state = await getCurrent();
        await check(
          "initiator-visible",
          request.status === 200 &&
            replace &&
            (await admin.announcementText()).includes(message) &&
            !(await admin.announcementText()).includes(oldMessage),
        );
        await check(
          "peer-result",
          banner.visible &&
            banner.info &&
            !banner.warning &&
            banner.message !== oldMessage &&
            color.toLowerCase() === "#2563eb" &&
            state !== null &&
            state.id !== old.id &&
            !(await pageBanner(page1)).visible,
        );
      });

      await operation("announcement.observe.withdraw", async (check) => {
        await resetAdminEmpty();
        await waitPopupHidden(popup1);
        const message = "withdraw warning " + randomUUID();
        await uiPublish({
          level: "warning",
          message,
          expiresAt: Date.now() + 3_600_000,
        });
        await waitPopup(popup1, { message, level: "warning" });
        await waitPage(page1, message);
        await waitBadge(popup1, "!");
        const reason = "withdraw announcement reason";
        const request = await uiWithdraw(reason);
        await waitPopupHidden(popup1);
        await waitBadge(popup1, "");
        await waitPage(page1, null);
        await check(
          "initiator-visible",
          request.status === 200 && (await admin.isVisible("当前没有公告")),
        );
        await check(
          "peer-result",
          !(await popup1.announcement()).visible &&
            (await popup1.badgeText()) === "" &&
            !(await pageBanner(page1)).visible &&
            (await getCurrent()) === null,
        );
      });

      await operation("announcement.observe.expire", async (check) => {
        const message = "expire warning " + randomUUID();
        const expiresAt = Date.now() + 6000;
        const published = await publishViaApi("warning", message, expiresAt);
        await adminRefresh();
        await waitAdminMessage(message);
        const visible = await waitPopup(popup1, {
          message,
          level: "warning",
        });
        await waitPage(page1, message);
        await waitBadge(popup1, "!");
        const hidden = await until(
          async () => {
            const banner = await popup1.announcement();
            const page = await pageBanner(page1);
            return !banner.visible && !page.visible ? true : false;
          },
          "announcement expires on clients",
          12000,
        );
        await waitBadge(popup1, "");
        await check(
          "initiator-visible",
          published.id.length > 0 &&
            (await admin.announcementText()).includes(message),
        );
        await check(
          "peer-result",
          visible.visible &&
            visible.warning &&
            hidden === true &&
            (await popup1.badgeText()) === "" &&
            !(await pageBanner(page1)).visible,
        );
      });

      const dismissFlow = async (
        key: string,
        how: "popup" | "page",
      ): Promise<void> => {
        await operation(key, async (check) => {
          const message = "dismiss " + how + " " + randomUUID();
          await publishViaApi("warning", message, Date.now() + 3_600_000);
          await adminRefresh();
          await waitAdminMessage(message);
          await waitPopup(popup1, { message, level: "warning" });
          await waitPopup(popup2, { message, level: "warning" });
          await waitPage(page1, message);
          await waitPage(page2, message);
          await waitBadge(popup1, "!");
          const started = performance.now();
          if (how === "popup") await popup1.dismissAnnouncement();
          else {
            await page1.locator(".announcement-dismiss").click();
            // Clicking the page closes the browser action popup; reopen the
            // same client's popup to inspect its entry point again.
            await popup1.close().catch(() => undefined);
            popup1 = await lab.openPopup();
            await until(
              async () => (await popup1.view()).connected,
              "popup reopened after page dismiss",
            );
          }
          await waitPopupHidden(popup1);
          await waitBadge(popup1, "");
          await waitPage(page1, null);
          const hiddenImmediately =
            !(await popup1.announcement()).visible &&
            (await popup1.badgeText()) === "" &&
            !(await pageBanner(page1)).visible;
          await delay(STABILITY_MS + 100);
          const elapsed = performance.now() - started;
          const stayedHidden =
            elapsed >= STABILITY_MS &&
            !(await popup1.announcement()).visible &&
            (await popup1.badgeText()) === "" &&
            !(await pageBanner(page1)).visible;
          const otherUnaffected =
            (await popup2.announcement()).visible &&
            (await popup2.announcement()).message === message &&
            (await popup2.badgeText()) === "!" &&
            (await pageBanner(page2)).visible &&
            (await pageBanner(page2)).message === message;
          // Same-ID memory: leave and rejoin this client only.
          await popup1.leave();
          await waitPopupHidden(popup1);
          await popup1.join(invite);
          await until(async () => {
            const view = await popup1.view();
            return view.joined && view.connected;
          }, "dismissing client rejoined");
          await delay(400);
          const sameIdHiddenAfterRejoin =
            !(await popup1.announcement()).visible &&
            (await popup1.badgeText()) === "" &&
            !(await pageBanner(page1)).visible &&
            (await popup2.announcement()).message === message;
          // A new ID is not covered by the remembered dismissal.
          const nextMessage = "new id after dismiss " + randomUUID();
          await publishViaApi("warning", nextMessage, Date.now() + 3_600_000);
          const nextBanner = await waitPopup(popup1, {
            message: nextMessage,
            level: "warning",
          });
          await waitPage(page1, nextMessage);
          await waitBadge(popup1, "!");
          const newIdVisible =
            nextBanner.visible &&
            nextBanner.message === nextMessage &&
            (await popup2.announcement()).message === nextMessage;
          await check(
            "initiator-visible",
            hiddenImmediately && sameIdHiddenAfterRejoin,
          );
          await check(
            "stability-window",
            stayedHidden &&
              otherUnaffected &&
              sameIdHiddenAfterRejoin &&
              newIdVisible,
          );
        });
      };
      await dismissFlow("announcement.dismiss.popup", "popup");
      await dismissFlow("announcement.dismiss.page", "page");

      await operation("announcement.observe.late-join", async (check) => {
        await resetAdminEmpty();
        await waitPopupHidden(popup1);
        const message = "late join announcement " + randomUUID();
        const { request } = await uiPublish({
          level: "warning",
          message,
          expiresAt: Date.now() + 3_600_000,
        });
        await waitPopup(popup1, { message, level: "warning" });
        const late = await lab.addClient();
        await routeSite(late.context, clip, lab.network.url);
        await new BilibiliPage(late.page).open(videos[0]);
        const latePopup = await late.open(lab.network.url);
        try {
          await latePopup.join(invite);
          await until(async () => {
            const view = await latePopup.view();
            return view.joined && view.connected;
          }, "late extension joined");
          const banner = await waitPopup(latePopup, {
            message,
            level: "warning",
          });
          await waitBadge(latePopup, "!");
          await waitPage(late.page, message);
          await check(
            "initiator-visible",
            request.status === 200 &&
              (await admin.announcementText()).includes(message),
          );
          await check(
            "peer-result",
            banner.visible &&
              banner.warning &&
              banner.message === message &&
              (await latePopup.badgeText()) === "!",
          );
        } finally {
          await latePopup.close().catch(() => undefined);
        }
      });

      ops.finish(
        catalog
          .filter(
            (item) =>
              item.requirementId === "REQ-F045" &&
              (item.operationKey.startsWith("announcement.observe.") ||
                item.operationKey.startsWith("announcement.dismiss.")),
          )
          .map((item) => item.operationKey),
      );
    } finally {
      await ops.save();
      await output.json("admin", {
        requests: adminSession.requests,
        tokenCaptured: adminSession.token.length > 0,
      });
      await lab.service.saveEvents();
      if (!adminSession.page.isClosed())
        await output.capture(adminSession.page, "admin");
    }
  },
};
