import assert from "node:assert/strict";
import { cp, chmod, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { client } from "../../../bench/spike/browser.mjs";
import { until, dispose } from "../../../bench/spike/runtime.mjs";
import { prepareServer } from "./server.js";
import { buildExtension, validateBuild } from "./build.js";
import { operations } from "./operations.js";
import type { Scenario } from "./runner.js";

// Only in this diagnostic copy. Gate the real profile read once a URL has
// been saved through the popup. No settings or room responses are synthesized.
const intercept = `(()=>{
 const area=chrome.storage.local;
 const get=area.get.bind(area);
 area.get=async key=>{
   const value=await get(key);
   if(key==="bili-syncplay-profile" && value[key]?.serverUrl){
     area.get=get;
     await new Promise((resolve,reject)=>{self.finishProfile=fail=>fail?reject(Error("profile unavailable")):resolve()});
   }
   return value;
 };
 self.ports={opened:0,closed:0,sent:0};
 chrome.runtime.onConnect.addListener(port=>{
   if(port.name!=="popup-state")return;
   const first=++self.ports.opened===1;
   port.onDisconnect.addListener(()=>self.ports.closed++);
   const send=port.postMessage.bind(port);
   port.postMessage=msg=>{if(first)self.ports.sent++;return send(msg)};
 });
})();`;

export const bootstrap: Scenario = {
  id: "bootstrap",
  sensitive: true,
  async execute(run, output, metadata) {
    const server = await prepareServer(run);
    const build = await buildExtension(run, "chrome", server.bootstrap);
    const copy = join(run.runtime, "profile-delay");
    await cp(build.dir, copy, { recursive: true });
    const workerPath = join(copy, "background.js");
    const original = await readFile(workerPath, "utf8");
    await chmod(workerPath, 0o600);
    await writeFile(workerPath, intercept + "\n" + original, "utf8");
    await chmod(workerPath, 0o400);
    const ops = operations(run, output, metadata, "bootstrap");
    const clean: (() => Promise<void>)[] = [];
    run.defer(() => dispose(clean));
    const c = await client(
      join(run.runtime, "cold"),
      copy,
      undefined,
      false,
      clean,
      server.bootstrap,
    );
    const service = await server.start([c.origin]);
    metadata.browser = c.context.browser()?.version();
    metadata.origins = [c.origin];
    metadata.port = new URL(service.url).port;
    await output.watch(c.context, "owner");
    const initial = await c.popup(server.bootstrap);
    output.notePopup();
    await initial.configure(service.url);
    await initial.click("summary");
    await initial.click("label.toggle-row");
    await initial.check(
      "!document.querySelector('#page-share-button-enabled').checked",
      "button setting",
    );
    await initial.close();
    const worker = c.context.serviceWorkers()[0];
    const popup = async (hold?: "port" | "query") => {
      const page = await c.context.newPage();
      // Gate delivery only. Both replies still come from the real worker.
      if (hold)
        await page.addInitScript({
          content: `(()=>{
        const runtime=chrome.runtime;
        const send=runtime.sendMessage.bind(runtime),connect=runtime.connect.bind(runtime);
        let release;
        const gate=new Promise(resolve=>release=resolve);
        window.releaseReply=release;
        window.order=[];
        runtime.sendMessage=async (...args)=>{
          const response=await send(...args);
          if(args[0].type==="popup:get-state"){
            if("${hold}"==="query")await gate;
            window.order.push("query");
          }
          return response;
        };
        runtime.connect=(...args)=>{
          const port=connect(...args);
          const add=port.onMessage.addListener.bind(port.onMessage);
          port.onMessage.addListener=listener=>add(async message=>{
            if(message.type==="background:state"){
              if("${hold}"==="port")await gate;
              window.order.push("port");
            }
            listener(message);
          });
          return port;
        };
      })()`,
        });
      await page.goto(c.origin + "/popup.html");
      await until(
        () => worker.evaluate("typeof self.finishProfile==='function'"),
        "delayed storage",
      );
      assert.equal(
        await page.locator("#create-room,#save-server-url").count(),
        0,
      );
      return page;
    };
    try {
      await c.stop();
      await ops.operation(
        "popup.bootstrap.close-before-ready",
        async (check) => {
          const early = await popup();
          await until(
            () => worker.evaluate("ports.opened===1"),
            "early popup port",
          );
          await early.close();
          await until(
            () => worker.evaluate("ports.closed===1"),
            "disconnect before profile",
          );
          await worker.evaluate("finishProfile(false)");
          const proof = await c.context.newPage();
          await proof.goto(c.origin + "/popup.html");
          await proof.locator("#create-room").waitFor();
          await proof.close();
          await check(
            "initiator-visible",
            early.isClosed() && (await worker.evaluate("ports.sent===0")),
          );
        },
      );
      await ops.operation("popup.bootstrap.restore-settings", async (check) => {
        for (const hold of ["port", "query"] as const) {
          await c.stop();
          const page = await popup(hold);
          await worker.evaluate("finishProfile(false)");
          await page.locator("#create-room").waitFor();
          assert.equal(
            await page.evaluate("window.order[0]"),
            hold === "port" ? "query" : "port",
          );
          assert.equal(
            await page.locator("#server-url").inputValue(),
            service.url,
          );
          assert.ok(
            !(await page.locator("#page-share-button-enabled").isChecked()),
          );
          if (hold === "query") {
            // A newer port update must survive the delayed initial query.
            await page.locator("summary").click();
            await page.locator("label.toggle-row").click();
            await page.waitForFunction(
              "document.querySelector('#page-share-button-enabled').checked && window.order.length>1",
            );
          }
          await page.evaluate("window.releaseReply()");
          await page.waitForFunction(`window.order.includes("${hold}")`);
          assert.equal(
            await page.locator("#page-share-button-enabled").isChecked(),
            hold === "query",
          );
          await page.close();
        }
        await check("initiator-visible", true);
      });
      await ops.operation("popup.bootstrap.init-error", async (check) => {
        await c.stop();
        const page = await popup();
        await worker.evaluate("finishProfile(true)");
        await page.locator("#status-message").waitFor();
        await check(
          "initiator-visible",
          (await page.locator("#status-message").innerText()).includes(
            "initialization failed",
          ),
        );
        await page.close();
      });
      await validateBuild(run, build, "chrome", server.bootstrap);
      ops.finish([
        "popup.bootstrap.restore-settings",
        "popup.bootstrap.close-before-ready",
        "popup.bootstrap.init-error",
      ]);
    } finally {
      await ops.save();
    }
  },
};
