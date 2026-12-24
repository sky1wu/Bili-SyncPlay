import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { extensionOrigin } from "../../../bench/spike/browser.mjs";
import { buildExtension, validateBuild } from "./build.js";
import { requireRunId, type Run } from "./run.js";
import type { Scenario } from "./runner.js";
import { requireCleanCheckout } from "./windows-local.js";
import { prepareServer } from "./server.js";
import { BilibiliPage, routeSite, videos } from "./site.js";

const edge =
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

type EdgeRole = "owner" | "member";
function homeName(role?: EdgeRole) {
  return role ? "edge-" + role : "edge";
}

export async function edgeProfile(run: Run, role?: EdgeRole) {
  const home = join(run.runtime, homeName(role));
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
async function waitForExit(run: Run, timeout: number, role?: EdgeRole) {
  const id = requireRunId(run.id);
  const check = [
    "$ErrorActionPreference='Stop'",
    "$deadline=[DateTime]::UtcNow.AddSeconds(" + timeout + ")",
    "while (Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' AND CommandLine LIKE '%" +
      id +
      "%" +
      homeName(role) +
      "%'\") {",
    "if ([DateTime]::UtcNow -ge $deadline) { throw 'Edge still running' }",
    "Start-Sleep -Milliseconds 250",
    "}",
  ].join("\n");
  await promisify(execFile)(
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", check],
    { timeout: (timeout + 3) * 1000, windowsHide: true },
  );
}

export async function launchEdge(run: Run, dir: string, role?: EdgeRole) {
  // Chromium interprets a comma as a second extension path.
  if (dir.includes(",")) throw Error("Ambiguous extension directory");
  const { profile, env } = await edgeProfile(run, role);
  const context = await chromium
    .launchPersistentContext(profile, {
      executablePath: edge,
      headless: true,
      chromiumSandbox: true,
      timeout: 15000,
      env,
      args: [
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--no-proxy-server",
        ...(role ? ["--remote-debugging-port=0"] : []),
        "--load-extension=" + dir,
        "--disable-extensions-except=" + dir,
      ],
    })
    .catch(async (error) => {
      await waitForExit(run, 40, role);
      throw error;
    });
  let errors = 0;
  context.on("weberror", () => errors++);
  run.defer(async () => {
    const browser = context.browser();
    const connected = browser?.isConnected();
    try {
      await context.close();
    } finally {
      await waitForExit(run, 5, role);
    }
    assert.ok(connected && !browser?.isConnected(), "Unexpected Edge exit");
    assert.equal(errors, 0, "Uncaught browser errors");
  });
  context.setDefaultTimeout(10000);
  return { context, profile };
}

export function localEdge(
  id: string,
  scope: string,
  execute: Scenario["execute"],
): Scenario {
  return {
    id,
    sensitive: true,
    // Playwright allows 30 s for graceful close before killing the process.
    // Keep the profile until that finishes and CIM confirms process exit.
    cleanupTimeoutMs: 45000,
    async execute(run, output, metadata) {
      const checkout = async () => requireCleanCheckout(metadata.commit);
      await output.step("checkout", checkout);
      metadata.product = "Microsoft Edge";
      metadata.scope = scope;
      await execute(run, output, metadata);
      await output.step("checkout-after", checkout);
    },
  };
}

export const windowsEdge = localEdge(
  "windows-edge-local",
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
      launchEdge(run, build.dir),
    );
    metadata.browser = context.browser()?.version();
    await output.watch(context, "edge");
    const origin = await output.step("worker", () => extensionOrigin(context));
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
