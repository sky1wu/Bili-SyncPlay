import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { readFile, rm, chmod, writeFile } from "node:fs/promises";
import { unzipSync } from "fflate";
import { buildExtension } from "../src/build.js";
import { verifyFirefoxSession } from "../src/firefox-driver.js";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { FirefoxEvents, observeFirefox } from "../src/firefox-events.js";
import { packageFirefox, verifyEventPage } from "../src/firefox-page.js";
import { firefoxPrefs, fixtureTarget } from "../src/firefox-site.js";
import { createRun } from "../src/run.js";
import { prepareServer } from "../src/server.js";
import { windowsOptions } from "../src/windows-local.js";

test("Firefox requires a deliberate system-access opt-in for the temporary session", () => {
  assert.deepEqual(windowsOptions(["firefox", "--allow-system-access"]), {
    browser: "firefox",
    sync: true,
  });
  for (const args of [
    ["firefox"],
    ["firefox", "--sync"],
    ["edge", "--allow-system-access"],
    ["clock", "firefox"],
    ["firefox", "--allow-system-access", "-profile"],
  ])
    assert.throws(() => windowsOptions(args));
});

test("Firefox requires the exact temporary profile and active certificate verification", () => {
  const caps = {
    browserName: "firefox",
    "moz:profile": "local",
    acceptInsecureCerts: false,
  };
  verifyFirefoxSession(caps, "local");
  for (const change of [
    { "moz:profile": "personal" },
    { acceptInsecureCerts: true },
    { acceptInsecureCerts: undefined },
    { browserName: "chrome" },
  ])
    assert.throws(() => verifyFirefoxSession({ ...caps, ...change }, "local"));
  const prefs = firefoxPrefs(5050);
  assert.equal(prefs["network.proxy.type"], 1);
  assert.equal(prefs["network.proxy.ssl"], "127.0.0.1");
  assert.equal(prefs["network.proxy.ssl_port"], 5050);
  assert.equal(prefs["network.proxy.http_port"], 5050);
  assert.equal(prefs["network.proxy.failover_direct"], false);
  assert.equal(prefs["security.enterprise_roots.enabled"], false);
  assert.equal(
    prefs["network.dns.localDomains"],
    "www.bilibili.com,api.bilibili.com",
  );
  for (const host of ["www.bilibili.com", "api.bilibili.com"])
    assert.ok(fixtureTarget(host + ":443"));
  for (const target of [
    "api.bilibili.com:80",
    "www.bilibili.com.invalid:443",
    "www.bilibili.com@bad.invalid:443",
    "127.0.0.1:443",
    "www.bilibili.com",
  ])
    assert.ok(!fixtureTarget(target));
});

test("Firefox checks both the installed manifest and its exact event-page origin", () => {
  const origin = "moz-extension://" + randomUUID();
  const manifest = {
    manifest_version: 3,
    background: { scripts: [origin + "/background.js"] },
  };
  verifyEventPage(manifest, origin);
  assert.throws(() =>
    verifyEventPage(manifest, "moz-extension://" + randomUUID()),
  );
  for (const background of [
    { service_worker: "background.js" },
    { ...manifest.background, service_worker: "background.js" },
    { scripts: [] },
  ])
    assert.throws(() => verifyEventPage({ ...manifest, background }, origin));
});

const page = "https://www.bilibili.com/video/test";
const api = "https://api.bilibili.com/x/web-interface/nav";
function observe(
  log: FirefoxEvents,
  url: string,
  marker: string | null = "local",
  end = "network.responseCompleted",
  status = 200,
) {
  const request = { url, request: randomUUID() };
  log.record(
    { method: "network.beforeRequestSent", params: { request } },
    "local",
  );
  if (!end) return;
  const headers = [
    { name: "Authorization", value: { value: "Bearer private" } },
  ];
  if (marker) headers.push({ name: "X-E2E-Fixture", value: { value: marker } });
  log.record(
    { method: end, params: { request, response: { status, headers } } },
    "local",
  );
}
test("BiDi evidence requires both local responses and never persists URLs, headers or console text", () => {
  const log = new FirefoxEvents();
  observe(log, page + "?private");
  assert.throws(() => log.verify());
  observe(log, api);
  log.record(
    { method: "log.entryAdded", params: { type: "private", level: "error" } },
    "local",
  );
  log.verify();
  assert.deepEqual(log.console, ["console-error"]);
  assert.doesNotMatch(
    JSON.stringify(log),
    /private|Authorization|bilibili|Bearer/,
  );
});
test("unmarked, misdirected, failed or incomplete traffic invalidates an otherwise valid run", () => {
  for (const bad of [
    (l: FirefoxEvents) => observe(l, page, null),
    (l: FirefoxEvents) => observe(l, api, "other"),
    (l: FirefoxEvents) => observe(l, "https://example.invalid/"),
    (l: FirefoxEvents) => observe(l, "https://www.bilibili.com./"),
    (l: FirefoxEvents) => observe(l, "http://api.bilibili.com/"),
    (l: FirefoxEvents) => observe(l, api, "local", ""),
    (l: FirefoxEvents) => observe(l, api, "local", "network.fetchError"),
  ]) {
    const log = new FirefoxEvents();
    observe(log, page);
    observe(log, api);
    bad(log);
    assert.throws(() => log.verify(), /provenance/);
  }
});

test("XPI packaging rejects a Chrome build and a changed archive", async (t) => {
  const run = await createRun();
  t.after(() => run.close());
  t.after(() => rm(run.artifacts, { recursive: true }));
  const sink = await prepareServer(run);
  const chrome = await buildExtension(run, "chrome", sink.bootstrap);
  await assert.rejects(packageFirefox(run, chrome, sink.bootstrap));
  const firefox = await buildExtension(run, "firefox", sink.bootstrap);
  const archive = await packageFirefox(run, firefox, sink.bootstrap);
  await archive.verify();
  const entries = unzipSync(await readFile(archive.xpi));
  const manifest = JSON.parse(Buffer.from(entries["manifest.json"]).toString());
  assert.deepEqual(manifest.background, {
    scripts: ["background.js"],
    type: "module",
  });
  assert.ok(entries["background.js"] && entries["_locales/en/messages.json"]);
  await chmod(archive.xpi, 0o600);
  await writeFile(archive.xpi, "changed");
  await assert.rejects(archive.verify());
});

test("Firefox allows exact generated origins and rejects malformed or mixed lists", async (t) => {
  const run = await createRun();
  t.after(() => run.close());
  t.after(() => rm(run.artifacts, { recursive: true }));
  const server = await prepareServer(run);
  const origin = "moz-extension://" + randomUUID();
  for (const invalid of [
    "moz-extension://other",
    "moz-extension://*",
    origin + ":42",
    origin + "/popup.html",
    "chrome-extension://" + "a".repeat(32),
  ]) {
    await assert.rejects(
      server.start([origin, invalid]),
      /exact extension origins/,
    );
  }
});

test("only a refusal marked by this proxy may appear as a remote 403", () => {
  for (const marker of ["local", "other", null]) {
    const log = new FirefoxEvents();
    observe(log, page);
    observe(log, api);
    log.verify();
    observe(
      log,
      "https://example.invalid/",
      marker,
      "network.responseCompleted",
      403,
    );
    if (marker === "local") log.verify();
    else assert.throws(() => log.verify(), /provenance/);
  }
});

test("wait for API completion and check late BiDi traffic after closing the observer", async (t) => {
  const run = await createRun();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => run.close());
  t.after(() => server.close());
  t.after(() => rm(run.artifacts, { recursive: true }));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  server.on("connection", (socket) =>
    socket.once("message", () =>
      socket.send(JSON.stringify({ id: 1, type: "success" })),
    ),
  );
  const log = new FirefoxEvents();
  const finish = await observeFirefox(
    run,
    "ws://127.0.0.1:" + address.port,
    "local",
    log,
  );
  observe(log, page);
  assert.equal(log.ready(), false);
  observe(log, api);
  assert.ok(log.ready());
  for (const socket of server.clients)
    socket.send(
      JSON.stringify({
        type: "event",
        method: "network.beforeRequestSent",
        params: { request: { url: page, request: "late" } },
      }),
    );
  await assert.rejects(finish(), /provenance incomplete/);
});
