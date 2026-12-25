import { errors, type Page, type Response } from "playwright-core";
import {
  Blocked,
  checkRoute,
  documentRoute,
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
async function gate(page: Page, duringSeek: boolean) {
  return page.evaluate(
    ({ selector, duringSeek }) => {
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

      const text = [
        document.title,
        ...errors.map((el) => el.innerText),
        ...login.map((el) => el.innerText),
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
      if (
        /登录(?:后)?(?:才可|方可|才能|即可|可)?(?:观看|播放|继续|解锁)|请先登录|需(?:要)?登录/.test(
          text,
        )
      )
        return "login-required" as const;
      if (login.length) {
        const dialog =
          '.bili-login-dialog, dialog[open], [role="dialog"], [aria-modal="true"], iframe, input[type="password"]';
        if (login.some((el) => el.closest(dialog) || el.querySelector(dialog)))
          return "login-modal" as const;
        if (login.some((el) => el.contains(document.activeElement)))
          return "login-focus" as const;
        // A class name alone also matches nonblocking header hints. Require
        // positive evidence that the player is available and unobstructed.
        const media = Array.from(
          document.querySelectorAll<HTMLVideoElement>(selector),
        ).find(
          (v) =>
            v.checkVisibility({
              visibilityProperty: true,
              opacityProperty: true,
            }) && v.getClientRects().length,
        );
        // A seek can temporarily drop readyState to HAVE_METADATA. Playback
        // readiness is checked independently before interaction and after seek.
        if (
          !media ||
          media.error ||
          (media.readyState < 2 &&
            !(duringSeek && media.seeking && media.readyState === 1))
        )
          return "login-no-player" as const;
        const box = media.getBoundingClientRect();
        for (const panel of login) {
          const rect = panel.getBoundingClientRect();
          if (
            rect.left < box.right &&
            rect.right > box.left &&
            rect.top < box.bottom &&
            rect.bottom > box.top
          )
            return { overlay: "panel-overlap" } as const;
        }
        // A separate backdrop can intercept input even when the panel itself
        // sits in a corner. Never dismiss or click through that backdrop.
        const root =
          media.closest(".bpx-player-container, #bilibili-player") ??
          media.closest(".bilibili-player-video, .bpx-player-video-wrap");
        const hit = document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2,
        );
        const normalLayer =
          hit === media ||
          hit?.matches(
            ".bpx-player-dm-wrap, .bpx-player-dm-wrap > canvas, .bpx-player-video-area, .bpx-player-video-wrap",
          );
        if (media.closest("[inert]"))
          return { overlay: "player-inert" } as const;
        if (!hit) return { overlay: "no-center-hit" } as const;
        if (!root?.contains(hit)) return { overlay: "outside-player" } as const;
        if (!normalLayer) return { overlay: "unknown-player-layer" } as const;
      }
      if (/仅限.*地区|所在地区|地区限制|版权.*限制/.test(text))
        return "region" as const;
      if (
        /已下架|视频不存在|页面不存在|稿件不可见|大会员专享|付费观看/.test(text)
      )
        return "unavailable" as const;
      return login.length ? ("login-hint" as const) : null;
    },
    { selector: playerSelector, duringSeek },
  );
}

export function watchPublicPage(page: Page, target: PublicPage) {
  const accessSignals: string[] = [];
  const overlayReasons: string[] = [];
  const navigation: {
    status: number;
    route: ReturnType<typeof documentRoute>;
    redirected: boolean;
  }[] = [];
  function record(label: string, list = accessSignals) {
    if (!list.includes(label)) list.push(label);
  }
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

  async function guard({
    fallback,
    duringSeek = false,
  }: { fallback?: Blocked["reason"]; duringSeek?: boolean } = {}) {
    const route = checkRoute(target, page.url());
    if (signal) {
      record("network-" + signal);
      throw new Blocked(signal);
    }
    if (route === "risk" || route === "login") {
      record("route-" + route);
      throw new Blocked(route);
    }
    if (fallback === "login" || fallback === "risk") {
      record("http-" + fallback);
      throw new Blocked(fallback);
    }
    const result = await gate(page, duringSeek && identity !== undefined);
    const overlay = result !== null && typeof result === "object";
    if (overlay) record(result.overlay, overlayReasons);
    const observed = overlay ? "login-overlay" : result;
    if (observed) record(observed);
    const visible =
      observed === "login-hint"
        ? null
        : observed === "login-modal" ||
            observed === "login-required" ||
            observed === "login-no-player" ||
            observed === "login-focus" ||
            observed === "login-overlay"
          ? "login"
          : observed;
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
    function noteDocument(res: Response) {
      const request = res.request();
      if (!request.isNavigationRequest() || res.frame() !== page.mainFrame())
        return;
      navigation.push({
        status: res.status(),
        route: documentRoute(target, res.url()),
        redirected: request.redirectedFrom() !== null,
      });
    }
    page.on("response", noteDocument);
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
        await guard({ fallback: "network" });
      throw error;
    } finally {
      page.off("response", noteDocument);
    }
    status = response?.status();
    await guard({
      fallback: response ? httpBlock(response.status()) : "network",
    });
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
    await guard();
    const button = page
      .locator(".bpx-player-ctrl-play, .bilibili-player-video-btn-start")
      .filter({ visible: true })
      .first();
    if (await button.count()) await button.click({ timeout: 4000 });
    else {
      // Only release focus held by the share button we just clicked.
      // Never send Space to a login field or another focused control.
      const safe = await page.evaluate(() => {
        const focused = document.activeElement?.shadowRoot?.activeElement;
        if (
          focused instanceof HTMLButtonElement &&
          focused.matches("button.share-button")
        )
          focused.blur();
        return (
          document.activeElement === document.body ||
          document.activeElement instanceof HTMLVideoElement
        );
      });
      await guard();
      if (!safe) throw Error("Cannot safely target the player shortcut");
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
    accessSignals,
    overlayReasons,
    navigation,
  };
}
