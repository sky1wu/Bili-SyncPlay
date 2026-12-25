// Offline control for the live adapter. Never invoke launchPublicChrome here.
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { launch } from "../../../bench/spike/browser.mjs";
import { sampleClip } from "../../../bench/spike/clip.mjs";
import { dispose, listen } from "../../../bench/spike/runtime.mjs";
import { Diagnostics } from "../src/artifacts.js";
import { buildExtension } from "../src/build.js";
import { checkPublicPage } from "../src/live-canary.js";
import {
  Blocked,
  RegressionError,
  publicPages,
  publicTargets,
  type PublicPage,
} from "../src/live-policy.js";
import { createRun, withRun } from "../src/run.js";
import { prepareServer } from "../src/server.js";
import { markup, videos } from "../src/site.js";

type Variant =
  | "bvid-only"
  | "hint"
  | "mini"
  | "overlay"
  | "inert"
  | "offscreen"
  | "modal"
  | "required"
  | "challenge"
  | "hidden"
  | "backdrop"
  | "inner-mask"
  | "focus"
  | "short-seek"
  | "stuck-seek"
  | "metadata";

async function offline(
  target: PublicPage,
  block?:
    | "404"
    | "redirect-404"
    | "risk"
    | "login"
    | "unavailable"
    | "risk-503"
    | "ignore-seek",
  variant?: Variant,
) {
  const run = await createRun();
  try {
    await withRun(run, async () => {
      const output = new Diagnostics(run, true);
      const server = await prepareServer(run);
      const build = await buildExtension(run, "chrome", server.bootstrap);
      const clean: Array<() => Promise<void>> = [];
      run.defer(() => dispose(clean));
      const { context } = await launch(
        join(run.runtime, "offline"),
        build.dir,
        undefined,
        false,
        clean,
      );
      const clip =
        block && block !== "ignore-seek"
          ? ""
          : await sampleClip(run.runtime, 24);
      let count = 0;
      const redirectPort =
        block === "redirect-404"
          ? await listen(
              createServer((_req, res) => {
                res
                  .writeHead(404, { "Content-Type": "text/html" })
                  .end("private-body");
              }),
              clean,
            )
          : undefined;
      await context.route("https://**/*", (route) => {
        const url = route.request().url();
        if (url.startsWith("https://api.bilibili.com/x/web-interface/nav"))
          return route.fulfill({
            json: { code: -101, data: { isLogin: false } },
          });
        if (url.endsWith("/private-frame"))
          return route.fulfill({ status: 404, body: "private-frame" });
        if (url !== target.url) return route.abort();
        count++;
        if (redirectPort)
          return route.fulfill({
            status: 302,
            headers: {
              location:
                "http://127.0.0.1:" +
                redirectPort +
                "/private-path?token=private-query",
            },
          });
        if (block === "404")
          return route.fulfill({
            status: 404,
            contentType: "text/html",
            body: '<iframe src="/private-frame"></iframe><script defer src="/private-script.js"></script>private-body',
          });
        if (block && block !== "ignore-seek")
          return route.fulfill({
            status: block === "unavailable" || block === "risk-503" ? 503 : 200,
            contentType: "text/html",
            body:
              block === "unavailable"
                ? "No page"
                : block === "login"
                  ? '<div class="bili-mini-login">login</div>'
                  : '<div class="geetest_panel">challenge</div>',
          });
        const html =
          markup(videos[0], clip) +
          `<script>
          if (${block === "ignore-seek"}){
            const player=document.querySelector("video");
            const read=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,"currentTime").get;
            Object.defineProperty(player,"currentTime",{get:()=>read.call(player),set(){}});
          }
          document.addEventListener("keydown",e=>{
            if(e.code==="Space"){e.preventDefault();const v=document.querySelector("video");v.paused?v.play():v.pause()}
          });
          if(location.pathname.startsWith("/festival/")){
            const bvid=new URL(location.href).searchParams.get("bvid");
            window.player={__getUserParams:()=>({input:{bvid,cid:621}})};
            if (${variant !== "bvid-only"}) history.replaceState({},"",location.href+"&cid=621");
          }
          const variant=${JSON.stringify(variant ?? "")};
          if(variant && variant!=="bvid-only")document.addEventListener("click",e=>{
            if(!e.composedPath().some(n=>n.classList?.contains("share-button")))return;
            setTimeout(()=>{
              const el=document.createElement("div");
              el.className=variant==="mini"?"bili-mini-login":"login-panel-popover";
              el.style.cssText="position:fixed;right:4px;top:4px;z-index:5000";
              el.textContent=variant==="required"?"登录后继续观看":"登录后可查看历史";
              if(variant==="short-seek" || variant==="stuck-seek"){
                const media=document.querySelector("video");
                media.addEventListener("seeking",()=>{
                  Object.defineProperties(media,{
                    seeking:{value:true,configurable:true},
                    readyState:{value:1,configurable:true},
                  });
                  if(variant==="short-seek")setTimeout(()=>{
                    delete media.seeking;delete media.readyState;
                  },160);
                },{once:true});
              }
              if(variant==="overlay")el.style.inset="0";
              if(variant==="inert")document.querySelector("video").inert=true;
              if(variant==="offscreen")document.querySelector("video").style.transform="translateY(200vh)";
              if(variant==="modal")el.setAttribute("aria-modal","true");
              if(variant==="hidden")el.hidden=true;
              if(variant==="metadata")Object.defineProperty(document.querySelector("video"),"readyState",{value:1});
              if(variant==="backdrop"||variant==="inner-mask"){
                const mask=document.createElement("div");
                mask.className="private-layer";
                mask.style.cssText="position:fixed;inset:0;z-index:4000";
                const parent=variant==="inner-mask"?document.querySelector(".bpx-player-container"):document.body;
                parent.appendChild(mask);
              }
              if(variant==="challenge")el.classList.add("geetest_panel");
              document.body.appendChild(el);
              if(variant==="focus"){
                const input=document.createElement("input");
                el.appendChild(input);
                input.focus();
              }
            },120);
          },true);
        </script>`;
        return route.fulfill({ contentType: "text/html", body: html });
      });
      if (block === "404") {
        // Hold DOMContentLoaded until the child response has actually reached
        // the observer. Otherwise a missing main-frame filter could pass.
        const frameResponse = new Promise<void>((resolve) => {
          context.pages()[0].on("response", (response) => {
            if (response.url().endsWith("/private-frame")) resolve();
          });
        });
        await context.route("**/private-script.js", async (route) => {
          await frameResponse;
          await route.fulfill({
            contentType: "text/javascript",
            body: "/* private-script */",
          });
        });
      }
      const metadata: Record<string, unknown> = {};
      const work = checkPublicPage(target, context, server, output, metadata);
      if (block === "ignore-seek") {
        await assert.rejects(
          work,
          (error) =>
            error instanceof RegressionError && error.reason === "playback",
        );
        assert.equal(output.firstFailedStep, "seek");
      } else if (block) {
        await assert.rejects(
          work,
          (error) =>
            error instanceof Blocked &&
            error.reason ===
              (block === "risk-503"
                ? "risk"
                : block.endsWith("404")
                  ? "unavailable"
                  : block),
        );
        assert.equal(output.firstFailedStep, "public-navigation");
      } else if (
        variant &&
        [
          "overlay",
          "inert",
          "offscreen",
          "modal",
          "required",
          "challenge",
          "backdrop",
          "inner-mask",
          "focus",
          "metadata",
          "stuck-seek",
        ].includes(variant)
      ) {
        await assert.rejects(
          work,
          (error) =>
            error instanceof Blocked &&
            error.reason === (variant === "challenge" ? "risk" : "login"),
        );
        assert.equal(
          output.firstFailedStep,
          variant === "stuck-seek" ? "seek" : "local-share",
        );
      } else await work;
      if (block?.endsWith("404")) {
        assert.equal(metadata.httpStatus, 404);
        assert.deepEqual(
          metadata.navigation,
          block === "404"
            ? [{ status: 404, route: "target", redirected: false }]
            : [
                { status: 302, route: "target", redirected: false },
                { status: 404, route: "other-origin", redirected: true },
              ],
        );
        assert.ok(!server.events.includes("video_shared"));
      }
      const overlay = new Map([
        ["overlay", "panel-overlap"],
        ["inert", "player-inert"],
        ["offscreen", "no-center-hit"],
        ["backdrop", "outside-player"],
        ["inner-mask", "unknown-player-layer"],
      ]).get(variant ?? "");
      assert.deepEqual(metadata.overlayReasons, overlay ? [overlay] : []);
      assert.doesNotMatch(JSON.stringify(metadata), /private-/);
      if (variant) {
        const signals = {
          "bvid-only": [],
          hidden: [],
          hint: ["login-hint"],
          mini: ["login-hint"],
          overlay: ["login-overlay"],
          inert: ["login-overlay"],
          offscreen: ["login-overlay"],
          backdrop: ["login-overlay"],
          "inner-mask": ["login-overlay"],
          focus: ["login-focus"],
          metadata: ["login-no-player"],
          "short-seek": ["login-hint"],
          "stuck-seek": ["login-hint", "login-no-player"],
          required: ["login-required"],
          modal: ["login-modal"],
          challenge: ["risk"],
        };
        assert.deepEqual(metadata.accessSignals, signals[variant]);
        assert.ok(server.events.includes("video_shared"));
      }
      assert.equal(count, 1);
    });
  } finally {
    await rm(run.artifacts, { recursive: true });
  }
}

for (const target of publicPages)
  test("offline canary: " + target.kind, () => offline(target));
for (const reason of ["risk", "login", "unavailable", "risk-503"] as const)
  test("offline stops before sharing: " + reason, () =>
    offline(publicTargets.video, reason),
  );

for (const block of ["404", "redirect-404"] as const)
  test("festival navigation: " + block, () =>
    offline(publicTargets.festival, block),
  );

test("a disabled seek cannot pass via normal playback heartbeats", () =>
  offline(publicTargets.video, "ignore-seek"));

test("festival playback works without adding a CID to the address bar", () =>
  offline(publicTargets.festival, undefined, "bvid-only"));
for (const variant of [
  "hint",
  "mini",
  "hidden",
  "overlay",
  "inert",
  "offscreen",
  "modal",
  "required",
  "challenge",
  "backdrop",
  "inner-mask",
  "focus",
  "metadata",
  "short-seek",
  "stuck-seek",
] as const)
  test("episode login signal during sharing: " + variant, () =>
    offline(publicTargets.bangumi, undefined, variant),
  );
