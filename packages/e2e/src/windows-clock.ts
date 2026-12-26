import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { CLOCK_SYNC_INTERVAL_MS } from "../../../extension/src/background/clock-sync.js";
import { duration, offset } from "../../../bench/spike/clock.mjs";
import { sampleClip } from "../../../bench/spike/clip.mjs";
import { until } from "../../../bench/spike/runtime.mjs";
import { buildExtension, validateBuild } from "./build.js";
import { legacyClockControl } from "./clock-control.js";
import { launchClockServer } from "./clock-launcher.js";
import {
  calibration,
  clockVerdict,
  rawOffset,
  type Pong,
  type Advance,
} from "./clock-oracle.js";
import { timing, type Frame, type Pair } from "./oracles.js";
import { launchClients } from "./pair.js";
import { converge, players, expectEventually } from "./playback.js";
import { prepareServer } from "./server.js";
import { BilibiliPage, routeSite, videos } from "./site.js";
import { launchWindows, localWindows } from "./windows-browser.js";
import type { WindowsBrowser } from "./windows-local.js";
import type { Scenario } from "./runner.js";

type Client = Awaited<ReturnType<typeof launchClients>>["owner"];
type Popup = Awaited<ReturnType<Client["activePopup"]>>;

async function observePopup(popup: Popup, pongs: Pong[]) {
  const p = pongs.at(-1);
  if (!p || p.popup !== undefined) return;
  const display = await popup.read(`(()=>{
    const log = document.querySelector("#debug-logs").textContent;
    if (!log.includes("out=${p.out}ms in=${p.in}ms window=${p.window}")) return null;
    return document.querySelector("#clock-status .clock-metric-value")?.textContent;
  })()`);
  if (display === p.published + "ms") p.popup = Number(display.slice(0, -2));
}

function clockExecution(
  target: WindowsBrowser,
  legacy: boolean,
): Scenario["execute"] {
  return async (run, output, metadata) => {
    const sink = await prepareServer(run);
    const build = await buildExtension(
      run,
      "chrome",
      sink.bootstrap,
      legacy ? legacyClockControl : undefined,
    );
    metadata.extensionSha256 = build.digest;
    const { owner, member } = await launchClients(
      run,
      output,
      metadata,
      sink,
      build,
      launchWindows.bind(null, target),
    );
    assert.notEqual(owner.context, member.context);
    assert.ok(
      metadata.browser &&
        metadata.browser === member.context.browser()?.version(),
    );
    const service = await output.step("wsl-launch", () =>
      launchClockServer(run, [owner.origin, member.origin]),
    );
    metadata.port = new URL(service.url).port;
    metadata.wslPid = service.pid;
    const advances: Advance[] = [];
    const frames: Frame[] = [],
      samples: Pair[] = [];
    const pongs: { owner: Pong[]; member: Pong[] } = { owner: [], member: [] };
    const observations: Record<string, unknown> = { offset, duration };
    const video = videos[0];
    try {
      const clip = await sampleClip(run.runtime, 60);
      for (const side of ["owner", "member"] as const) {
        const client = side === "owner" ? owner : member;
        await routeSite(client.context, clip, service.url);
        await client.watchPlayback(
          (f: Frame) => frames.push({ ...f, side }),
          (p: Pong) => {
            const last = frames
              .filter((f) => f.side === side && f.direction === "in")
              .at(-1);
            const snapshot =
              last && last.serverTime !== undefined
                ? {
                    seq: last.seq,
                    actorId: last.actorId,
                    serverTime: last.serverTime,
                  }
                : undefined;
            pongs[side].push({ ...p, raw: rawOffset(p), snapshot });
          },
          side === "member" ? (v: Advance) => advances.push(v) : undefined,
        );
      }
      const player = new BilibiliPage(owner.page);
      await player.open(video);
      await output.step("create-join-share", async () => {
        const left = await owner.configureAndReopen(service.url);
        await left.create();
        const invite = await left.inviteFromPopup();
        output.register(invite);
        output.register(invite.split(":")[1]);
        await left.close();
        const right = await member.configureAndReopen(service.url);
        await right.join(invite);
        await right.close();
        await member.receive(async () => {
          const popup = await owner.open(service.url);
          await popup.share();
          await expectEventually(
            async () => (await popup.view()).video === video.bvid,
            "video shared",
          );
          await popup.close();
        });
        await member.page.waitForURL(video.url);
        await new BilibiliPage(member.page).ready(video);
        await sink.closeBootstrapSink();
        assert.equal(sink.unexpectedRequests, 0);
      });
      const read = await players(owner.page, member.page);
      const left = await owner.activePopup(service.url);
      const right = await member.activePopup(service.url);
      const observe = () =>
        Promise.all([
          observePopup(left, pongs.owner),
          observePopup(right, pongs.member),
        ]);
      await output.step("fixed-calibration", async () => {
        await until(
          async () => {
            await observe();
            return Object.values(pongs).every(
              (rows) => rows.length >= 2 && rows[1].popup !== undefined,
            );
          },
          "two fixed pongs per browser",
          CLOCK_SYNC_INTERVAL_MS + timing.timeout,
        );
        for (const rows of Object.values(pongs)) calibration(rows);
      });
      await left.close();
      observations.beforePlay = {
        owner: await player.verifyStart(),
        member: await new BilibiliPage(member.page).verifyStart(),
      };
      const play = performance.now();
      await player.control("Play");
      await converge(
        read,
        { playing: true, rate: 1, url: video.url },
        frames,
        play,
        samples,
        "fixed-offset play",
      );
      const playingPopup = await owner.activePopup(service.url);
      const begin = await service.begin();
      const start = performance.now();
      await output.step("linear-drift", async () => {
        while (true) {
          const pair = await read();
          samples.push(pair);
          await Promise.all([
            observePopup(playingPopup, pongs.owner),
            observePopup(right, pongs.member),
          ]);
          const elapsed = pair.at - start;
          const latest = frames
            .filter((f) => f.direction === "in" && f.side === "member")
            .at(-1);
          if (
            elapsed >= duration + timing.window &&
            latest &&
            pair.at - latest.at > timing.window + timing.maxGap
          )
            break;
          if (elapsed > duration + timing.timeout)
            throw Error("No final sampling window");
          await sleep(70);
        }
      });
      const end = performance.now();
      await Promise.all([playingPopup.close(), right.close()]);
      const server = { begin, ...(await service.finish()) };
      Object.assign(observations, { start, end, server });
      await validateBuild(run, build, "chrome", sink.bootstrap);
      const result = await output.step("clock-evidence", async () =>
        clockVerdict(
          { ...pongs, start, end, server, frames, samples, advances },
          video.url,
        ),
      );
      Object.assign(observations, result);
      metadata.clockVerdict = result.verdict;
      await output.step("clock-convergence", async () => {
        assert.equal(result.verdict, "converged");
        assert.ok(!legacy, "Legacy compensation unexpectedly converged");
      });
    } finally {
      await output.json("playback", {
        pongs,
        frames,
        samples,
        observations,
        advances,
      });
      await output.capturePair(owner.page, member.page);
    }
  };
}

export function windowsClock(target: WindowsBrowser, legacy: boolean) {
  return localWindows(
    target,
    legacy ? "wsl-clock-legacy" : "wsl-clock",
    clockExecution(target, legacy),
  );
}
