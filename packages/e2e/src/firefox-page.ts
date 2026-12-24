import assert from "node:assert/strict";
import { chmod, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { zipSync } from "fflate";
import { until } from "../../../bench/spike/runtime.mjs";
import { digest } from "./artifacts.js";
import { validateBuild, type Build } from "./build.js";
import type { firefoxDriver } from "./firefox-driver.js";
import type { Player } from "./oracles.js";
import type { Run } from "./run.js";
import { verifyColdStart, videos } from "./site.js";

export type Firefox = Awaited<ReturnType<typeof firefoxDriver>>;
export async function packageFirefox(run: Run, build: Build, sink: string) {
  await validateBuild(run, build, "firefox", sink);
  const entries: Record<string, Buffer> = {};
  for (const file of await readdir(build.dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!file.isFile()) continue;
    const path = join(file.parentPath, file.name);
    entries[relative(build.dir, path).split(sep).join("/")] =
      await readFile(path);
  }
  const bytes = zipSync(entries);
  const xpi = join(run.runtime, "firefox.xpi");
  await writeFile(xpi, bytes, { flag: "wx" });
  await chmod(xpi, 0o400);
  const sha = digest(bytes);
  return {
    xpi,
    sha,
    async verify() {
      assert.equal(digest(await readFile(xpi)), sha);
      await validateBuild(run, build, "firefox", sink);
    },
  };
}

export function verifyEventPage(
  manifest: {
    manifest_version: number;
    background: { service_worker?: string | null; scripts?: string[] };
  },
  origin: string,
) {
  assert.equal(manifest.manifest_version, 3);
  // Firefox represents absent optional manifest fields as null.
  assert.ok(manifest.background.service_worker == null);
  assert.deepEqual(manifest.background.scripts, [origin + "/background.js"]);
}

export async function configureFirefox(
  client: Firefox,
  sink: string,
  url: string,
) {
  await client.navigate(client.origin + "/popup.html");
  await until(
    () => client.script("return !!document.querySelector('#create-room')"),
    "Firefox popup",
  );
  const manifest = await client.script("return browser.runtime.getManifest()");
  verifyEventPage(manifest, client.origin);
  assert.equal(
    await client.script("return document.querySelector('#server-url').value"),
    sink,
  );
  await client.click("summary");
  await client.fill("#server-url", url);
  await client.click("#save-server-url");
  await until(
    () =>
      client.script(
        "return document.querySelector('#debug-logs').textContent.includes('Server URL updated')",
      ),
    "Firefox settings",
  );
  await client.click("summary");
}

export async function joined(client: Firefox, count: number) {
  await until(
    () =>
      client.script(
        "return !document.querySelector('#room-panel-joined').hidden && document.querySelector('#server-status').classList.contains('is-connected') && document.querySelectorAll('.member-chip').length===arguments[0]",
        count,
      ),
    "Firefox room",
  );
  // Read only fixed event labels. Never transfer the original log messages.
  const events: string[] = await client.script(
    "return [...document.querySelectorAll('#debug-logs .log-line')].filter(e=>e.textContent.includes('[background]')).map(e=>e.textContent.includes('Clock sync offset=')?'clock-sync':'background')",
  );
  assert.ok(
    events.length &&
      events.every((e) => e === "clock-sync" || e === "background"),
  );
  return events;
}

const shareButton =
  "[...document.body.children].map(e=>e.shadowRoot?.querySelector('.share-button')).find(Boolean)";
export async function readyFirefox(client: Firefox) {
  await until(
    () =>
      client.script(
        "return location.href===arguments[0] && window.__biliSyncplayNavHooked__ && !!(" +
          shareButton +
          ") && document.querySelector('video')?.readyState>=3",
        videos[0].url,
      ),
    "Firefox page bridge",
  );
}

export async function shareFirefox(client: Firefox) {
  // Use the injected page control without warming autoplay with a pointer gesture.
  await client.script(
    "const button=" +
      shareButton +
      "; if(button.disabled || !button.getClientRects().length) throw Error('No share button');button.click()",
  );
}

export async function coldFirefox(client: Firefox) {
  return verifyColdStart(
    await client.script(
      "const v=document.querySelector('video');return {muted:v.muted,attribute:v.defaultMuted,paused:v.paused,activated:navigator.userActivation.hasBeenActive,plays:window.audit.plays,playCalls:window.audit.playCalls,mounts:window.audit.mounts}",
    ),
  );
}

export async function firefoxPlayer(client: Firefox): Promise<Player> {
  const result = await client.script(
    "const v=document.querySelector('video');return {time:v.currentTime,paused:v.paused,rate:v.playbackRate,ready:v.readyState,seeking:v.seeking,muted:v.muted,at:performance.now(),url:location.href}",
  );
  assert.equal(result.url, videos[0].url);
  return result;
}
