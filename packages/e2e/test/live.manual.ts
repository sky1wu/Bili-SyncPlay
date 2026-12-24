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
  type PublicPage,
} from "../src/live-policy.js";
import { createRun, withRun } from "../src/run.js";
import { prepareServer } from "../src/server.js";
import { markup, videos } from "../src/site.js";

async function offline(
  target: PublicPage,
  block?: "risk" | "login" | "unavailable" | "risk-503" | "ignore-seek",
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
            history.replaceState({},"",location.href+"&cid=621");
          }
        </script>`;
        return route.fulfill({ contentType: "text/html", body: html });
      });
      const work = checkPublicPage(target, context, server, output, {});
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
      } else await work;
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
    offline(publicPages[0], reason),
  );

test("a disabled seek cannot pass via normal playback heartbeats", () =>
  offline(publicPages[0], "ignore-seek"));
