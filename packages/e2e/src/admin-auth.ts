import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { launchAdminSession } from "./admin-browser.js";
import { AdminPage } from "./admin-page.js";
import { prepareAdminServer } from "./admin-server.js";
import { catalog } from "./catalog.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";

const requirement = "REQ-F040";

export const adminAuth: Scenario = {
  id: "admin-auth",
  sensitive: true,
  async execute(run, output, metadata) {
    let now = Date.now();
    const sessionTtlMs = 60_000;
    const service = await prepareAdminServer(run, output, {
      sessionTtlMs,
      now: () => now,
    });
    await service.start();
    const session = await launchAdminSession(run, output, service, metadata);
    const admin = new AdminPage(session);
    const ops = operations(run, output, metadata, "admin-auth");
    const { operation } = ops;
    try {
      await admin.openAdmin();
      await admin.waitLoginPage();

      await operation("admin.auth.login-failure", async (check) => {
        const mark = session.mark();
        await admin.fillLogin(service.username, "definitely-not-the-password");
        await admin.submitLogin();
        const request = await session.waitFor(
          mark,
          (item) =>
            item.method === "POST" &&
            item.path === "/api/admin/auth/login" &&
            item.status !== undefined,
          "login failure response",
        );
        await admin.visible("用户名或密码错误。");
        await check(
          "initiator-visible",
          admin.path() === "/admin-next/login" &&
            (await admin.isVisible("用户名或密码错误。")),
        );
        await check(
          "server-result",
          request.status === 401 &&
            request.bearer === "none" &&
            session.token === "",
        );
      });

      await operation("admin.auth.login-success", async (check) => {
        const mark = session.mark();
        await admin.login(service.username, service.password);
        const request = await session.waitFor(
          mark,
          (item) =>
            item.method === "POST" &&
            item.path === "/api/admin/auth/login" &&
            item.status === 200 &&
            item.loginAdmin !== undefined,
          "login success response",
        );
        const token = await session.readyToken();
        const account = await admin.page
          .locator(".admin-layout__account")
          .innerText();
        const logins = session
          .since(mark)
          .filter(
            (item) =>
              item.method === "POST" && item.path === "/api/admin/auth/login",
          );
        await check(
          "initiator-visible",
          admin.path() === "/admin-next/overview" &&
            (await admin.title()) === "概览" &&
            account.includes(service.username) &&
            account.includes(service.role) &&
            (await admin.isVisible("连接数")),
        );
        await check(
          "server-result",
          logins.length === 1 &&
            request.status === 200 &&
            request.bearer === "none" &&
            request.loginAdmin?.username === service.username &&
            request.loginAdmin?.role === service.role &&
            token.length > 0,
        );
      });

      await operation("admin.auth.restore-retry", async (check) => {
        const totalLoginsBefore = session.requests.filter(
          (item) =>
            item.method === "POST" && item.path === "/api/admin/auth/login",
        ).length;
        const mark = session.mark();
        session.failNext("/api/admin/me", 1, { status: 503 });
        await admin.page.reload({ waitUntil: "domcontentloaded" });
        const failed = await session.waitFor(
          mark,
          (item) =>
            item.method === "GET" &&
            item.path === "/api/admin/me" &&
            item.status !== undefined,
          "first /me failure",
        );
        const errorState = await admin.authError();
        await check(
          "initiator-visible",
          errorState.title &&
            errorState.retry &&
            admin.path() !== "/admin-next/login",
        );
        await check(
          "error",
          errorState.title &&
            errorState.retry &&
            /Injected failure/.test(errorState.subtitle),
        );
        // No automatic retry may happen before the user presses the button.
        await delay(700);
        const beforeClick = session
          .since(mark)
          .filter(
            (item) => item.method === "GET" && item.path === "/api/admin/me",
          );
        await check(
          "server-result",
          beforeClick.length === 1 &&
            beforeClick[0].status === 503 &&
            beforeClick[0].bearer === "same" &&
            (await admin.authError()).retry,
        );

        const clickMark = session.mark();
        await admin.retryButton().click();
        const fresh = await session.waitFor(
          clickMark,
          (item) =>
            item.method === "GET" &&
            item.path === "/api/admin/me" &&
            item.status === 200 &&
            item.identity !== undefined,
          "new /me identity after retry",
        );
        await admin.waitPath("/admin-next/overview");
        await admin.visible("连接数");
        const account = await admin.page
          .locator(".admin-layout__account")
          .innerText();
        const afterRetry = session
          .since(clickMark)
          .filter(
            (item) => item.method === "GET" && item.path === "/api/admin/me",
          );
        const during = session.since(mark);
        const loginsDuring = during.filter(
          (item) =>
            item.method === "POST" && item.path === "/api/admin/auth/login",
        ).length;
        const totalLoginsAfter = session.requests.filter(
          (item) =>
            item.method === "POST" && item.path === "/api/admin/auth/login",
        ).length;
        await check(
          "retry-click",
          afterRetry.length === 1 && fresh.seq > failed.seq,
        );
        await check(
          "new-me",
          fresh.method === "GET" &&
            fresh.path === "/api/admin/me" &&
            fresh.status === 200 &&
            fresh.identity?.username === service.username &&
            fresh.identity?.role === service.role,
        );
        await check(
          "same-bearer",
          fresh.bearer === "same" && failed.bearer === "same",
        );
        await check(
          "restored",
          admin.path() === "/admin-next/overview" &&
            (await admin.title()) === "概览" &&
            account.includes(service.username) &&
            account.includes(service.role) &&
            (await admin.isVisible("连接数")) &&
            loginsDuring === 0 &&
            totalLoginsAfter === totalLoginsBefore,
        );
      });

      await operation("admin.auth.logout", async (check) => {
        const mark = session.mark();
        const previousToken = session.token;
        await admin.logout();
        const request = await session.waitFor(
          mark,
          (item) =>
            item.method === "POST" &&
            item.path === "/api/admin/auth/logout" &&
            item.status !== undefined,
          "logout response",
        );
        const rejected = await fetch(service.httpUrl + "/api/admin/me", {
          headers: { Authorization: "Bearer " + previousToken },
          signal: AbortSignal.timeout(3000),
        });
        await rejected.text();
        await check(
          "initiator-visible",
          admin.path() === "/admin-next/login" &&
            (await admin.isVisible("登录管理控制台")) &&
            (await admin.page.locator(".admin-layout").count()) === 0,
        );
        await check(
          "server-result",
          request.status === 200 &&
            request.bearer === "same" &&
            rejected.status === 401,
        );
      });

      // Fresh UI login as setup for the independent expiry path.
      await admin.login(service.username, service.password);
      await operation("admin.auth.session-expire", async (check) => {
        const mark = session.mark();
        now += sessionTtlMs + 1;
        await admin.refreshButton().click();
        const expired = await session.waitFor(
          mark,
          (item) =>
            item.method === "GET" &&
            item.path === "/api/admin/overview" &&
            item.status !== undefined,
          "expired session response",
        );
        await admin.waitLoginPage();
        await check(
          "initiator-visible",
          admin.path() === "/admin-next/login" &&
            (await admin.isVisible("登录管理控制台")) &&
            (await admin.page.locator(".admin-layout").count()) === 0,
        );
        await check(
          "server-result",
          expired.status === 401 && expired.bearer === "same",
        );
      });

      ops.finish(
        catalog
          .filter((item) => item.requirementId === requirement)
          .map((item) => item.operationKey),
      );
      assert.ok(true);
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
