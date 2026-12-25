// Offline control for the live adapter. Never invoke launchPublicChrome here.
import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { launch } from "../../../bench/spike/browser.mjs";
import { sampleClip } from "../../../bench/spike/clip.mjs";
import { dispose } from "../../../bench/spike/runtime.mjs";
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
  block?: "risk" | "login" | "unavailable" | "risk-503" | "ignore-seek",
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
      await context.route("https://**/*", (route) => {
        const url = route.request().url();
        if (url.startsWith("https://api.bilibili.com/x/web-interface/nav"))
          return route.fulfill({
            json: { code: -101, data: { isLogin: false } },
          });
        if (url !== target.url) return route.abort();
        count++;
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
              if(variant==="modal")el.setAttribute("aria-modal","true");
              if(variant==="hidden")el.hidden=true;
              if(variant==="metadata")Object.defineProperty(document.querySelector("video"),"readyState",{value:1});
              if(variant==="backdrop"||variant==="inner-mask"){
                const mask=document.createElement("div");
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
            error.reason === (block === "risk-503" ? "risk" : block),
        );
        assert.equal(output.firstFailedStep, "public-navigation");
      } else if (
        variant &&
        [
          "overlay",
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
      if (variant) {
        const signals = {
          "bvid-only": [],
          hidden: [],
          hint: ["login-hint"],
          mini: ["login-hint"],
          overlay: ["login-overlay"],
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

test("a disabled seek cannot pass via normal playback heartbeats", () =>
  offline(publicTargets.video, "ignore-seek"));

test("festival playback works without adding a CID to the address bar", () =>
  offline(publicTargets.festival, undefined, "bvid-only"));
for (const variant of [
  "hint",
  "mini",
  "hidden",
  "overlay",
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
