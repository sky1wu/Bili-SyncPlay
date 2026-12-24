import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "@playwright/test";
import { browserHome } from "./server.mjs";
import { observe } from "./devtools.mjs";
import { sourceLine, until } from "./runtime.mjs";

export const videoUrl = "https://www.bilibili.com/video/BV1xx411c7mD/";
export async function launch(home, dist, ca, headed, clean) {
  const profile = home + "/profile";
  const context = await chromium.launchPersistentContext(profile, {
    headless: !headed,
    channel: "chromium",
    env: browserHome(home, ca),
    timeout: 15000,
    args: [
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
      "--no-proxy-server",
      ...(dist
        ? [
            "--remote-debugging-port=0",
            "--load-extension=" + dist,
            "--disable-extensions-except=" + dist,
          ]
        : []),
    ],
  });
  let errors = 0;
  context.on("weberror", () => errors++);
  clean.push(async () => {
    await context.close();
    assert.equal(context.browser()?.isConnected(), false);
    assert.equal(errors, 0, "uncaught browser error");
  });
  context.setDefaultTimeout(10000);
  return { context, profile };
}

export async function client(home, dist, ca, headed, clean, initial) {
  const { context, profile } = await launch(home, dist, ca, headed, clean);
  return attachClient(context, profile, dist, clean, initial);
}

/** @param {import("playwright-core").BrowserContext} context */
export async function extensionOrigin(context) {
  const matches = (worker) =>
    /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(worker.url());
  const sw =
    context.serviceWorkers().find(matches) ??
    (await context.waitForEvent("serviceworker", matches));
  const { host, pathname } = new URL(sw.url());
  assert.equal(pathname, "/background.js");
  assert.match(host, /^[a-p]{32}$/);
  const origin = "chrome-extension://" + host;
  assert.equal(sw.url(), origin + "/background.js");
  return origin;
}

/** @param {import("playwright-core").BrowserContext} context */
export async function attachClient(context, profile, dist, clean, initial) {
  const origin = await extensionOrigin(context);
  const page = context.pages()[0];
  const driver = await context.newPage();
  // An inert packaged resource provides chrome.action without evaluating
  // the worker, even while its previous execution context is dead.
  await driver.goto(origin + "/popup.html");
  await driver.locator("#create-room").waitFor();
  assert.equal(await driver.locator("#server-url").inputValue(), initial);
  await driver.goto(origin + "/icon-16.png");
  const inspector = await observe(profile, dist, origin, clean);
  const active = () =>
    driver.evaluate(
      async () =>
        (await chrome.tabs.query({ active: true, currentWindow: true }))[0],
    );
  return {
    context,
    driver,
    active,
    origin,
    page,
    stop: inspector.stop,
    watchPlayback: inspector.watchPlayback,
    async popup(serverUrl) {
      const page = this.page;
      await page.bringToFront();
      const tab = await active();
      assert.equal(tab.url, page.url());
      const p = await inspector.open(driver, serverUrl);
      assert.equal((await active()).id, tab.id);
      const check = (expr, label) => until(() => p.read(expr), label);
      const click = async (selector) => {
        const el = "document.querySelector(" + JSON.stringify(selector) + ")";
        await check(
          el + "?.getClientRects().length && !" + el + ".disabled",
          selector,
        );
        const at = await p.read(
          "(()=>{const e=" +
            el +
            ';e.scrollIntoView({block:"center"});const b=e.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()',
        );
        for (const type of ["mousePressed", "mouseReleased"])
          await p.call("Input.dispatchMouseEvent", {
            type,
            ...at,
            button: "left",
            clickCount: 1,
          });
      };
      async function fill(selector, text) {
        await click(selector);
        await p.call("Input.dispatchKeyEvent", {
          type: "keyDown",
          modifiers: 2,
          code: "KeyA",
          key: "a",
          windowsVirtualKeyCode: 65,
          commands: ["selectAll"],
        });
        await p.call("Input.dispatchKeyEvent", {
          type: "keyUp",
          modifiers: 2,
          code: "KeyA",
          key: "a",
          windowsVirtualKeyCode: 65,
        });
        await p.call("Input.insertText", { text });
      }
      return {
        ...p,
        click,
        fill,
        check,
        async configure(url) {
          await click("summary");
          await check(
            "document.querySelector('details').open && document.querySelector('#server-url').checkVisibility()",
            "open advanced panel",
          );
          await fill("#server-url", url);
          await click("#save-server-url");
          await check(
            "document.querySelector('#debug-logs').textContent.includes('Server URL updated')",
            "save server",
          );
          await click("summary");
          await check(
            "!document.querySelector('details').open && ['server-url','page-share-button-enabled','debug-logs'].every(id=>!document.getElementById(id).checkVisibility())",
            "close advanced panel",
          );
        },
      };
    },
  };
}

export async function routeMedia(context, clip, muted, endpoint) {
  const html = `<!doctype html><title>Local sample</title><h1>Local sample</h1>
 <div class="bpx-player-container">
 <video ${muted ? "muted" : ""} playsinline preload="auto"></video>
 <button id="toggle" onclick="v.paused?v.play():v.pause()">Toggle</button>
 <button id="seek" onclick="v.currentTime+=5">Seek</button>
 <button id="rate" onclick="v.playbackRate=1.5">Rate</button>
 <button id="end" onclick="v.currentTime=v.duration-1">End</button>
 </div><script>
 const v=document.querySelector("video");
 v.muted=${muted};
 window.initialMuted=v.muted && v.defaultMuted;
 window.events=[];
 for(const t of ["play","pause","playing","ratechange","waiting","canplay","seeking","seeked","ended"])v.addEventListener(t,()=>events.push(t));
 v.src=URL.createObjectURL(new Blob([Uint8Array.from(atob("${clip}"),c=>c.charCodeAt(0))],{type:"video/webm"}));
 </script>`;

  await context.route("https://**/*", (route) => {
    const url = route.request().url();
    if (new URL(url).origin === endpoint.replace("wss:", "https:"))
      return route.continue();
    if (url === videoUrl || url === videoUrl.slice(0, -1))
      return route.fulfill({ contentType: "text/html", body: html });
    if (url.startsWith("https://api.bilibili.com/x/web-interface/nav"))
      return route.fulfill({ json: { code: -101, data: { isLogin: false } } });
    return route.abort();
  });
}

export async function observeContent(client, dist) {
  const { context, page } = client;
  const session = await context.newCDPSession(page);
  await session.send("Runtime.enable");
  await session.send("Debugger.enable");
  const signals = [];
  session.on("Runtime.consoleAPICalled", ({ args }) => {
    if (args[0]?.value === "m0:content")
      signals.push({ label: args[1].value, at: performance.now() });
  });
  const source = await readFile(dist + "/content.js", "utf8");
  await session.send("Debugger.setBreakpointByUrl", {
    url: client.origin + "/content.js",
    lineNumber: sourceLine(
      source,
      "return await chrome.runtime.sendMessage(message)",
    ),
    condition: '(console.debug("m0:content",message.type),false)',
  });
  await session.send("Debugger.setBreakpointByUrl", {
    url: client.origin + "/content.js",
    lineNumber:
      sourceLine(source, "if (response?.ok && response.roomState) {") + 1,
    condition: '(console.debug("m0:content","hydrated"),false)',
  });
  return signals;
}

export async function openOwner(client, dist) {
  const signals = await observeContent(client, dist);
  await client.page.goto(videoUrl);
  await confirmMedia(client.page, true);
  return signals;
}

export async function confirmMedia(page, muted) {
  const session = await page.context().newCDPSession(page);
  try {
    const media = await until(async () => {
      const { result } = await session.send("Runtime.evaluate", {
        expression: `window.__biliSyncplayNavHooked__ && Array.from(document.body.children).some(n=>n.shadowRoot?.querySelector('.share-button')) && document.querySelector("video")?.readyState>=3 && ({muted:window.initialMuted&&v.muted,played:events.includes("play"),activation:navigator.userActivation.hasBeenActive})`,
        returnByValue: true,
        userGesture: false,
      });
      return result.value;
    }, "bridge, share button and media");
    assert.equal(media.muted, muted);
    assert.ok(!media.played && !media.activation, "Unexpected media warm-up");
    assert.equal(
      new URL(page.url()).pathname.replace(/\/$/, ""),
      new URL(videoUrl).pathname.slice(0, -1),
    );
  } finally {
    await session.detach();
  }
}
