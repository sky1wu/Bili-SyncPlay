import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { bounded, until } from "../../../bench/spike/runtime.mjs";
import { isBareMozExtensionOrigin } from "../../../server/src/origin.js";
import { digest } from "./artifacts.js";
import { firefoxPrefs, type firefoxSite } from "./firefox-site.js";
import { FirefoxEvents, observeFirefox } from "./firefox-events.js";
import { requireManualWindows, windowsOptions } from "./windows-local.js";
import { waitForExit, type windowsProfile } from "./windows-browser.js";
import type { Run } from "./run.js";

const elementKey = "element-6066-11e4-a52e-4f735466cecf";
const driverHash =
  "e95b4eac7960ffcd5acbfd92bb7d49d48f99c1d01a20ddd297fef8c80821020d";

export function verifyFirefoxSession(
  caps: Record<string, unknown>,
  profile: string,
) {
  assert.ok(
    caps.browserName === "firefox" &&
      caps.acceptInsecureCerts === false &&
      caps["moz:profile"] === profile,
  );
}

export async function firefoxDriver(
  run: Run,
  role: "owner" | "member",
  home: Awaited<ReturnType<typeof windowsProfile>>,
  fixture: Awaited<ReturnType<typeof firefoxSite>>,
  xpi: string,
  events: FirefoxEvents,
) {
  requireManualWindows(
    process.platform,
    process.arch,
    Object.keys(process.env),
  );
  assert.equal(windowsOptions(process.argv.slice(2)).browser, "firefox");
  const { profile, env } = home;
  const binary = process.env.E2E_GECKODRIVER;
  if (
    !binary ||
    !isAbsolute(binary) ||
    digest(await readFile(binary)) !== driverHash
  )
    throw Error("Expected verified geckodriver 0.37.1 win64");
  const child = spawn(
    binary,
    [
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--websocket-port",
      "0",
      "--allow-system-access",
    ],
    {
      cwd: env.USERPROFILE,
      env: { ...env, SystemDrive: "C:" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const done = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  let failed = false;
  child.on("error", () => {
    failed = true;
  });
  // A failed driver shutdown must not skip the remaining process check.
  run.defer(() => waitForExit("firefox", run, 5, role));
  run.defer(async () => {
    try {
      // The session DELETE normally closes Firefox. Reap only our own driver
      // tree on a failed startup, then check for children using this run ID.
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        await promisify(execFile)(
          "C:\\Windows\\System32\\taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          { timeout: 5000, windowsHide: true },
        );
      }
      await bounded(done, "geckodriver exit", 6000);
      assert.ok(!failed);
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      child.stdout.destroy();
      child.stderr.destroy();
      await bounded(done, "geckodriver fallback exit", 3000);
      throw error;
    }
  });
  const port = await bounded(
    new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream }).on("line", (line) => {
          const match = line.match(
            /geckodriver\s+INFO\s+Listening on 127\.0\.0\.1:(\d+)$/,
          );
          if (match) {
            events.records.push("geckodriver-ready");
            resolve(Number(match[1]));
          }
          if (/Marionette\s+INFO\s+Listening on port/.test(line))
            events.records.push("marionette-ready");
          if (/\s(ERROR|WARN)\s/.test(line))
            events.records.push("driver-warning");
        });
      }
    }),
    "geckodriver start",
    8000,
  );
  let session = "";
  async function request(method: string, path: string, body?: object) {
    events.records.push(
      method + " " + path.replace(/\/element\/[^/]+/, "/element/:id"),
    );
    const res = await fetch(
      "http://127.0.0.1:" + port + "/session" + session + path,
      {
        method,
        body: body ? JSON.stringify(body) : undefined,
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(path === "" ? 18000 : 10000),
      },
    );
    if (!res.ok) {
      await res.body?.cancel();
      throw Error("WebDriver command failed: " + res.status);
    }
    return (await res.json()).value;
  }
  const init = await request("POST", "", {
    capabilities: {
      alwaysMatch: {
        browserName: "firefox",
        acceptInsecureCerts: false,
        webSocketUrl: true,
        "moz:firefoxOptions": {
          binary: "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
          args: ["-headless", "-no-remote", "-profile", profile],
          prefs: firefoxPrefs(fixture.port),
        },
      },
    },
  });
  session = "/" + init.sessionId;
  run.defer(async () => {
    await request("DELETE", "");
  });
  const caps = init.capabilities;
  verifyFirefoxSession(caps, profile);
  const finishMonitoring = await observeFirefox(
    run,
    caps.webSocketUrl,
    fixture.marker,
    events,
  );
  const post = (path: string, body: object = {}) => request("POST", path, body);
  const addon = await post("/moz/addon/install", {
    path: xpi,
    temporary: true,
  });
  assert.equal(addon, "bili-syncplay@bilibili-tools.local");
  const origin = await until(
    async () => {
      const data = await readFile(join(profile, "prefs.js"), "utf8");
      const line = data.match(
        /user_pref\("extensions.webextensions.uuids", (.*)\);/,
      );
      const uuid = line && JSON.parse(JSON.parse(line[1]))[addon];
      return uuid && "moz-extension://" + uuid;
    },
    "Firefox extension UUID",
    15000,
  );
  assert.ok(isBareMozExtensionOrigin(origin));
  async function element(selector: string) {
    const result = await post("/element", {
      using: "css selector",
      value: selector,
    });
    return "/element/" + result[elementKey];
  }
  return {
    origin,
    finishMonitoring,
    version: String(caps.browserVersion),
    navigate: (url: string) => post("/url", { url }),
    handles: async (): Promise<string[]> => request("GET", "/window/handles"),
    select: (handle: string) => post("/window", { handle }),
    script: (script: string, ...args: unknown[]) =>
      post("/execute/sync", { script, args }),
    async click(selector: string) {
      await post((await element(selector)) + "/click");
    },
    async fill(selector: string, text: string) {
      const path = await element(selector);
      await post(path + "/clear");
      await post(path + "/value", { text });
    },
    async image() {
      const data = await request(
        "GET",
        (await element("video")) + "/screenshot",
      );
      return Buffer.from(data, "base64");
    },
  };
}
