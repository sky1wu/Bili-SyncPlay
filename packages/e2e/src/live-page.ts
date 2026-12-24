import { errors, type Page, type Response } from "playwright-core";
import {
  Blocked,
  checkRoute,
  expectedVideo,
  httpBlock,
  navigationBlock,
  RegressionError,
  type PublicPage,
} from "./live-policy.js";

const playerSelector =
  ".bpx-player-video-wrap video, .bilibili-player-video video, #bilibili-player video, .bpx-player-container video";

// Ignore ordinary sign-in links, recommendations and comments. Check visible
// gates and player errors, never copy live document text into the report.
async function gate(page: Page) {
  return page.evaluate(() => {
    const [risk, login, errors] = [
      ".geetest_panel, .geetest_box, .bili-captcha, iframe[src*='captcha'], iframe[src*='geetest']",
      ".bili-mini-login, .bili-login-dialog, .login-panel-popover, iframe[src*='passport.bilibili.com/login']",
      ".bpx-player-error, .bpx-player-toast-wrap, .bpx-player-ending-panel, .error-container, .error-text, .error-wrap, .pay-bar",
    ].map((selector) =>
      Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(
        (el) =>
          el.checkVisibility({
            visibilityProperty: true,
            opacityProperty: true,
          }) && el.getClientRects().length,
      ),
    );
    if (risk.length) return "risk" as const;
    if (login.length) return "login" as const;
    const text = [
      document.title,
      ...errors.map((el) => el.innerText),
      ...(!document.querySelector("video")
        ? [document.body?.innerText.slice(0, 500)]
        : []),
    ].join(" ");
    if (
      /安全验证|验证码|风控|请求过于频繁|访问被拒绝|访问被拦截|请求被拦截|异常请求|访问异常|captcha/i.test(
        text,
      )
    )
      return "risk" as const;
    if (/仅限.*地区|所在地区|地区限制|版权.*限制/.test(text))
      return "region" as const;
    if (/登录后观看|请先登录|登录后继续/.test(text)) return "login" as const;
    if (
      /已下架|视频不存在|页面不存在|稿件不可见|大会员专享|付费观看/.test(text)
    )
      return "unavailable" as const;
    return null;
  });
}

export function watchPublicPage(page: Page, target: PublicPage) {
  const player = page.locator(playerSelector).filter({ visible: true }).first();
  let signal: "risk" | "login" | undefined;
  page.on("request", (request) => {
    if (!request.isNavigationRequest() || request.frame() !== page.mainFrame())
      return;
    const route = checkRoute(target, request.url());
    if (route === "risk" || route === "login") signal = route;
  });
  let identity: string | undefined;
  let status: number | undefined;
  page.on("response", (response) => {
    const url = URL.parse(response.url());
    if (!url || !/(^|\.)bilibili\.com$/.test(url.hostname)) return;
    if (
      [412, 429].includes(response.status()) ||
      (response.status() === 403 && /playurl/.test(url.pathname))
    )
      signal = "risk";
  });
  async function identify() {
    if (target.kind !== "festival") return expectedVideo(target);
    const active = await page.evaluate(() => {
      type Item = { bvid?: string; cid?: number };
      const site = window as Window & {
        player?: { __getUserParams?: () => { input?: Item } };
        __playinfo__?: { result?: { arc?: Item } };
        __INITIAL_STATE__?: { videoInfo?: Item };
      };
      const current = site.player?.__getUserParams?.()?.input;
      const cid = document
        .querySelector(
          "[data-cid].bpx-state-active,[data-cid].active,[data-cid].selected",
        )
        ?.getAttribute("data-cid");
      const source = cid
        ? [
            current,
            site.__playinfo__?.result?.arc,
            site.__INITIAL_STATE__?.videoInfo,
          ].find((item) => item?.bvid && String(item.cid) === cid)
        : current;
      return { bvid: source?.bvid, cid: String(source?.cid ?? "") };
    });
    return expectedVideo(target, active);
  }

  async function guard(fallback?: Blocked["reason"]) {
    const route = checkRoute(target, page.url());
    if (signal) throw new Blocked(signal);
    if (route === "risk" || route === "login") throw new Blocked(route);
    if (fallback === "login" || fallback === "risk")
      throw new Blocked(fallback);
    const visible = await gate(page);
    const block = navigationBlock(
      target,
      page.url(),
      signal,
      visible,
      fallback,
    );
    if (block) throw new Blocked(block);
    if (identity && identity !== (await identify()))
      throw new Blocked("redirect");
  }

  async function navigate() {
    let response: Response | null;
    try {
      response = await page.goto(target.url, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
    } catch (error) {
      if (page.isClosed()) throw error;

      if (
        error instanceof errors.TimeoutError ||
        (error instanceof Error && /net::ERR_/.test(error.message))
      )
        await guard("network");
      throw error;
    }
    status = response?.status();
    await guard(response ? httpBlock(response.status()) : "network");
  }

  async function ready() {
    await guard();
    try {
      await player.waitFor({ state: "visible", timeout: 15000 });
      await page.waitForFunction(
        (selector) => {
          const media = Array.from(
            document.querySelectorAll<HTMLVideoElement>(selector),
          ).find((v) => v.getClientRects().length);
          return (
            media &&
            media.readyState >= 2 &&
            Number.isFinite(media.duration) &&
            media.duration > 10
          );
        },
        playerSelector,
        { timeout: 15000 },
      );
    } catch (error) {
      await guard();
      if (error instanceof errors.TimeoutError) throw new Blocked("player");
      throw error;
    }
    await guard();
    const expected = await identify();
    if (!expected) throw new Blocked("unavailable");
    identity = expected;
    return expected;
  }

  async function injection() {
    await guard();
    try {
      await page.waitForFunction(
        () => {
          const site = window as Window & {
            __biliSyncplayNavHooked__?: boolean;
          };
          return (
            site.__biliSyncplayNavHooked__ &&
            [...document.body.children].some(
              (el) =>
                el.shadowRoot?.querySelector(".share-button")?.getClientRects()
                  .length,
            )
          );
        },
        undefined,
        { timeout: 10000 },
      );
    } catch (error) {
      await guard();
      if (error instanceof errors.TimeoutError)
        throw new RegressionError("injection");
      throw error;
    }
  }

  async function share() {
    await guard();
    const control = await page.evaluateHandle(() =>
      [...document.body.children]
        .map((el) =>
          el.shadowRoot?.querySelector<HTMLButtonElement>(
            "button.share-button",
          ),
        )
        .find((b) => b?.getClientRects().length),
    );
    try {
      const button = control.asElement();
      if (!button) throw new RegressionError("share");
      await button.click({ timeout: 4000 });
    } finally {
      await control.dispose();
    }
  }

  async function toggle() {
    const button = page
      .locator(".bpx-player-ctrl-play, .bilibili-player-video-btn-start")
      .filter({ visible: true })
      .first();
    if (await button.count()) await button.click({ timeout: 4000 });
    else {
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement)
          document.activeElement.blur();
      });
      await page.keyboard.press("Space");
    }
  }

  return {
    guard,
    navigate,
    ready,
    injection,
    share,
    player,
    toggle,
    status: () => status,
  };
}
