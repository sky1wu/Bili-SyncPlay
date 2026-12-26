import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright-core";
import { bounded } from "../../../bench/spike/runtime.mjs";
import { extensionOrigin } from "../../../bench/spike/browser.mjs";
import { buildExtension, validateBuild } from "./build.js";
import { requireRunId, type Run } from "./run.js";
import type { Scenario } from "./runner.js";
import { requireCleanCheckout, type WindowsBrowser } from "./windows-local.js";
import { prepareServer } from "./server.js";
import { BilibiliPage, routeSite, videos } from "./site.js";

const browsers = {
  edge: {
    product: "Microsoft Edge",
    executablePath:
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    process: "msedge.exe",
    loader: "--load-extension",
  },
  chrome: {
    product: "Google Chrome",
    executablePath:
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    process: "chrome.exe",
    loader: "Extensions.loadUnpacked",
  },
} as const;

type Role = "owner" | "member";
type ProfileBrowser = WindowsBrowser | "firefox";
function homeName(target: ProfileBrowser, role?: Role) {
  return role ? target + "-" + role : target;
}

export async function windowsProfile(
  target: ProfileBrowser,
  run: Run,
  role?: Role,
) {
  const home = join(run.runtime, homeName(target, role));
  const profile = join(home, "profile");
  await mkdir(home);
  await mkdir(profile);
  const local = join(home, "AppData", "Local");
  const roaming = join(home, "AppData", "Roaming");
  await mkdir(local, { recursive: true });
  await mkdir(roaming);
  if ((await realpath(profile)) !== profile) throw Error("Redirected profile");
  return {
    profile,
    env: {
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      USERPROFILE: home,
      LOCALAPPDATA: local,
      APPDATA: roaming,
      TEMP: home,
      TMP: home,
    },
  };
}

// A failed Playwright launch can reject before the browser process exits.
// Wait for this run and role only. Never kill browser processes by name.
export async function waitForExit(
  target: ProfileBrowser,
  run: Run,
  timeout: number,
  role?: Role,
) {
  const id = requireRunId(run.id);
  const executable =
    target === "firefox" ? "firefox.exe" : browsers[target].process;
  const check = [
    "$ErrorActionPreference='Stop'",
    "$deadline=[DateTime]::UtcNow.AddSeconds(" + timeout + ")",
    `while (Get-CimInstance Win32_Process -Filter "Name='${executable}' AND CommandLine LIKE '%${id}%${homeName(target, role)}%'") {`,
    "if ([DateTime]::UtcNow -ge $deadline) { throw 'Browser still running' }",
    "Start-Sleep -Milliseconds 250",
    "}",
  ].join("\n");
  await promisify(execFile)(
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", check],
    { timeout: (timeout + 3) * 1000, windowsHide: true },
  );
}

export function verifyChromeExtension(
  id: string,
  dir: string,
  origin: string,
  extensions: { id: string; path: string; enabled: boolean }[],
) {
  assert.match(id, /^[a-p]{32}$/);
  assert.equal(origin, "chrome-extension://" + id);
  assert.ok(
    extensions.length === 1 &&
      extensions[0].id === id &&
      extensions[0].enabled === true &&
      extensions[0].path === dir,
    "Chrome did not load the isolated extension",
  );
}

async function loadChromeExtension(context: BrowserContext, dir: string) {
  const browser = context.browser();
  assert.ok(browser);
  // The browser session uses Playwright's launch pipe, never a user session.
  const session = await browser.newBrowserCDPSession();
  try {
    const { id } = await session.send("Extensions.loadUnpacked", { path: dir });
    const { extensions } = await session.send("Extensions.getExtensions");
    verifyChromeExtension(id, dir, await extensionOrigin(context), extensions);
  } finally {
    await session.detach();
  }
}

export function launchWindows(
  target: WindowsBrowser,
  run: Run,
  dir: string,
  role?: Role,
) {
  return launch(target, run, dir, role, false);
}

// Only the dedicated live command gets normal network access. Keep its CDP
// connection on the launch pipe and use a disposable, muted profile.
export function launchPublicChrome(run: Run, dir: string) {
  return launch("chrome", run, dir, undefined, true);
}

async function launch(
  target: WindowsBrowser,
  run: Run,
  dir: string,
  role: Role | undefined,
  live: boolean,
) {
  // Chromium interprets a comma as a second extension path.
  if (dir.includes(",")) throw Error("Ambiguous extension directory");
  const { profile, env } = await windowsProfile(target, run, role);
  const context = await chromium
    .launchPersistentContext(profile, {
      executablePath: browsers[target].executablePath,
      ignoreDefaultArgs:
        target === "chrome" ? ["--disable-extensions"] : undefined,
      headless: true,
      chromiumSandbox: true,
      timeout: 15000,
      env,
      args: [
        ...(live
          ? ["--mute-audio"]
          : [
              "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
              "--no-proxy-server",
            ]),
        ...(role ? ["--remote-debugging-port=0"] : []),
        ...(target === "chrome"
          ? ["--enable-unsafe-extension-debugging"]
          : ["--load-extension=" + dir, "--disable-extensions-except=" + dir]),
      ],
    })
    .catch(async (error) => {
      await waitForExit(target, run, 40, role);
      throw error;
    });
  let errors = 0;
  context.on("weberror", (event) => {
    if (!live || event.page()?.url().startsWith("chrome-extension://"))
      errors++;
  });
  run.defer(async () => {
    const browser = context.browser();
    const connected = browser?.isConnected();
    try {
      await context.close();
    } finally {
      await waitForExit(target, run, 5, role);
    }
    assert.ok(connected && !browser?.isConnected(), "Unexpected browser exit");
    assert.equal(errors, 0, "Uncaught browser errors");
  });
  context.setDefaultTimeout(10000);
  if (target === "chrome")
    await bounded(
      loadChromeExtension(context, dir),
      "Chrome extension load",
      15000,
    );
  return { context, profile };
}

export function localWindows(
  target: WindowsBrowser,
  scope:
    | "live-site"
    | "manual-extension-load"
    | "manual-dual-client-sync"
    | "wsl-clock"
    | "wsl-clock-legacy",
  execute: Scenario["execute"],
): Scenario {
  return {
    id:
      "windows-" +
      target +
      (scope === "manual-extension-load"
        ? "-local"
        : scope === "manual-dual-client-sync"
          ? "-sync"
          : "-" + scope),
    sensitive: true,
    // Playwright allows 30 s for graceful close before killing the process.
    // Keep the profile until that finishes and CIM confirms process exit.
    cleanupTimeoutMs: 45000,
    async execute(run, output, metadata) {
      const checkout = async () => requireCleanCheckout(metadata.commit);
      await output.step("checkout", checkout);
      metadata.product = browsers[target].product;
      metadata.loader = browsers[target].loader;
      metadata.scope = scope;
      try {
        await execute(run, output, metadata);
      } finally {
        await output.step("checkout-after", checkout);
      }
    },
  };
}

export function windowsLoad(target: WindowsBrowser) {
  return localWindows(
    target,
    "manual-extension-load",
    async (run, output, metadata) => {
      const server = await output.step("bootstrap", () => prepareServer(run));
      metadata.port = new URL(server.bootstrap).port;
      const build = await output.step("build", () =>
        buildExtension(run, "chrome", server.bootstrap),
      );
      metadata.extensionSha256 = build.digest;
      const validate = () =>
        validateBuild(run, build, "chrome", server.bootstrap);
      await validate();
      const { context } = await output.step("launch", () =>
        launchWindows(target, run, build.dir),
      );
      metadata.browser = context.browser()?.version();
      await output.watch(context, target);
      const origin = await output.step("worker", () =>
        extensionOrigin(context),
      );
      metadata.origins = [origin];
      await output.step("popup-tab", async () => {
        const page = await context.newPage();
        await page.goto(origin + "/popup.html");
        await page.locator("#create-room").waitFor();
        assert.equal(
          await page.locator("#server-url").inputValue(),
          server.bootstrap,
        );
        await output.capture(page, "popup");
      });
      await output.step("page-bridge", async () => {
        // Keep the media source unassigned. This checks injection, not playback.
        const options = { delayMetadata: true };
        await routeSite(context, "", server.bootstrap, options);
        const page = await context.newPage();
        await new BilibiliPage(page).open(videos[0], options);
        await output.capture(page, "video");
      });
      await output.step("validate", validate);
    },
  );
}
