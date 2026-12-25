import assert from "node:assert/strict";
import type { BrowserContext, Page } from "playwright-core";
import type { RoomDetail } from "../../../server/src/admin/types.js";
import { extensionOrigin } from "../../../bench/spike/browser.mjs";
import { until } from "../../../bench/spike/runtime.mjs";
import { buildExtension, validateBuild } from "./build.js";
import { watchPublicPage } from "./live-page.js";
import {
  Blocked,
  liveResult,
  RegressionError,
  seekAdvanced,
  verifyIdentity,
  type PublicPage,
} from "./live-policy.js";
import { timing } from "./oracles.js";
import type { Scenario } from "./runner.js";
import { prepareServer } from "./server.js";
import { launchPublicChrome, localWindows } from "./windows-browser.js";

type Site = ReturnType<typeof watchPublicPage>;
type Inspect = () => Promise<RoomDetail>;

async function createRoom(
  popup: Page,
  origin: string,
  sink: string,
  url: string,
) {
  await popup.goto(origin + "/popup.html");
  await popup.locator("#create-room").waitFor();
  if ((await popup.locator("#server-url").inputValue()) !== sink)
    throw new RegressionError("popup");
  await popup.locator("summary").click();
  await popup.locator("#server-url").fill(url);
  await popup.locator("#save-server-url").click();
  await popup
    .locator("#debug-logs")
    .getByText("Server URL updated", { exact: false })
    .first()
    .waitFor({ state: "attached" });
  await popup.locator("summary").click();
  await popup.locator("#create-room").click();
  await popup.locator("#room-panel-joined").waitFor();
  const code = await popup.locator("#room-status").innerText();
  assert.match(code, /^[A-Z0-9]{6}$/i);
  return code;
}

async function extensionCheck<T>(
  site: Site,
  reason: "popup" | "share" | "playback",
  work: () => Promise<T>,
) {
  await site.guard();
  try {
    const value = await work();
    await site.guard();
    return value;
  } catch (error) {
    await site.guard();
    if (error instanceof Blocked || error instanceof RegressionError)
      throw error;
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" ||
        error.message === "Timed out: " + reason)
    )
      throw new RegressionError(reason);
    throw error;
  }
}

async function exercise(
  site: Site,
  expected: string,
  inspect: Inspect,
  action: "play" | "seek" | "rate" | "pause",
) {
  const previous = (await inspect()).room.playback;
  // Control the real HTML media element. No patched APIs or synthetic pages.
  const started = performance.now();
  const before = await site.player.evaluate(
    (element, command) => {
      if (!(element instanceof HTMLVideoElement)) return null;
      const time = element.currentTime;
      const rate = element.playbackRate;
      try {
        if (command === "seek") element.currentTime = time + 3;
        if (command === "rate") element.playbackRate = 1.5;

        return { time, rate };
      } catch (error) {
        if (
          error instanceof DOMException &&
          ["NotAllowedError", "NotSupportedError"].includes(error.name)
        )
          return null;
        throw error;
      }
    },
    action,
    { timeout: 8000 },
  );
  if (before === null || (action === "rate" && before.rate === 1.5))
    throw new Blocked("media-policy");
  // Only the seek itself may temporarily take a ready player back to metadata.
  // extensionCheck uses a strict guard on both completion and timeout.
  const duringSeek = action === "seek";
  await site.guard({ duringSeek });
  if (action === "play" || action === "pause") await site.toggle();
  const result = await until(
    async () => {
      await site.guard({ duringSeek });
      const state = await site.player.evaluate((el) =>
        el instanceof HTMLVideoElement
          ? {
              time: el.currentTime,
              rate: el.playbackRate,
              paused: el.paused,
              seeking: el.seeking,
              ready: el.readyState,
            }
          : null,
      );
      if (
        !state ||
        state.seeking ||
        state.ready < 2 ||
        state.paused !== (action === "pause") ||
        (action === "play" && state.time < before.time + 0.2) ||
        (action === "seek" && state.time < before.time + 2.5) ||
        ((action === "pause" || action === "rate") && state.rate !== 1.5)
      )
        return false;
      const { room } = await inspect();
      verifyIdentity(expected, room.sharedVideo);
      const p = room.playback;
      const elapsedMs = performance.now() - started;
      if (
        !p ||
        !room.ownerMemberId ||
        p.seq <= (previous?.seq ?? -1) ||
        p.actorId !== room.ownerMemberId ||
        p.playState !== (state.paused ? "paused" : "playing") ||
        p.playbackRate !== state.rate ||
        (action === "seek" &&
          !seekAdvanced(
            before.time,
            Math.max(before.rate, state.rate),
            elapsedMs,
            state.time,
            p.currentTime,
          )) ||
        (state.paused && Math.abs(p.currentTime - state.time) > timing.paused)
      )
        return false;
      return {
        before,
        elapsedMs,
        ...state,
        seq: p.seq,
        serverPosition: p.currentTime,
      };
    },
    "playback",
    action === "seek" ? timing.seekTimeout : timing.timeout,
  );
  return result;
}

export async function checkPublicPage(
  target: PublicPage,
  context: BrowserContext,
  sink: Awaited<ReturnType<typeof prepareServer>>,
  output: Parameters<Scenario["execute"]>[1],
  metadata: Record<string, unknown>,
) {
  const page = context.pages()[0];
  const site = watchPublicPage(page, target);
  metadata.accessSignals = site.accessSignals;
  metadata.overlayReasons = site.overlayReasons;
  metadata.navigation = site.navigation;
  try {
    await output.step("public-navigation", site.navigate);
  } finally {
    metadata.httpStatus = site.status();
  }
  const expected = await output.step("public-player", () => site.ready());
  metadata.videoId = expected;
  await output.step("extension-injection", () => site.injection());
  const origin = await extensionOrigin(context);
  metadata.origins = [origin];
  const service = await sink.start([origin]);
  await site.guard();
  metadata.port = new URL(service.url).port;
  const popup = await context.newPage();
  const code = await output.step("local-room", () =>
    extensionCheck(site, "popup", () =>
      createRoom(popup, origin, sink.bootstrap, service.wsUrl),
    ),
  );
  output.notePopup();
  const inspect: Inspect = await service.inspect(code);
  assert.equal((await inspect()).members.length, 1);
  await sink.closeBootstrapSink();
  assert.equal(sink.unexpectedRequests, 0);
  await page.bringToFront();
  await site.guard();
  await site.player.evaluate((el) => {
    if (el instanceof HTMLVideoElement) el.pause();
  });
  await output.step("local-share", () =>
    extensionCheck(site, "share", async () => {
      await site.share();
      let pausedSince: number | undefined;
      await until(async () => {
        await site.guard();
        const { room } = await inspect();
        if (!room.sharedVideo) return false;
        verifyIdentity(expected, room.sharedVideo);
        if (
          !room.ownerMemberId ||
          room.sharedVideo.sharedByMemberId !== room.ownerMemberId ||
          !(await popup.locator("#shared-video-card").isEnabled()) ||
          room.playback?.playState !== "paused" ||
          !(await site.player.evaluate(
            (v) => v instanceof HTMLVideoElement && v.paused,
          ))
        ) {
          pausedSince = undefined;
          return false;
        }
        pausedSince ??= performance.now();
        return performance.now() - pausedSince >= timing.window;
      }, "share");
    }),
  );
  const actions: Record<string, unknown> = {};
  try {
    for (const action of ["play", "seek", "rate", "pause"] as const) {
      actions[action] = await output.step(action, () =>
        extensionCheck(site, "playback", () =>
          exercise(site, expected, inspect, action),
        ),
      );
    }
    await site.guard();
  } finally {
    await output.json("playback", actions);
  }
}

export function liveScenario(target: PublicPage): Scenario {
  const scenario = localWindows(
    "chrome",
    "live-site",
    async (run, output, metadata) => {
      metadata.route = target.kind;
      metadata.requirements = ["REQ-F052", "REQ-F053"];
      const sink = await prepareServer(run, false, (value) =>
        output.register(value),
      );
      const build = await buildExtension(run, "chrome", sink.bootstrap);
      metadata.extensionSha256 = build.digest;
      const validate = () =>
        validateBuild(run, build, "chrome", sink.bootstrap);
      await validate();
      const { context } = await output.step("launch", () =>
        launchPublicChrome(run, build.dir),
      );
      metadata.browser = context.browser()?.version();
      await output.watch(context, "live");
      try {
        await checkPublicPage(target, context, sink, output, metadata);
      } finally {
        await validate();
        await output.json("server", sink.events);
      }
    },
  );
  return {
    ...scenario,
    id: scenario.id + "-" + target.kind,
    result: liveResult,
  };
}
