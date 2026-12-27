import { setTimeout as wait } from "node:timers/promises";
import { players } from "./playback.js";
import { stableWindow, timing, type Frame } from "./oracles.js";
import { until } from "../../../bench/spike/runtime.mjs";
import { scenario } from "./session.js";
import { videos } from "./site.js";
import { destination } from "./routes.js";

export const readiness = (["metadata", "canplay"] as const).map((mode) => {
  const key = "playback.late-readiness." + mode;
  return scenario(
    mode,
    [key, ...(mode === "metadata" ? ["share.cross-video-open"] : [])],
    async (s) => {
      const { owner, member, player, peer, ops } = s;
      const inspect = await s.room();
      const positions: number[] = [];
      const writes: number[] = [];
      await member.watchPlayback(
        (frame: Pick<Frame, "direction" | "currentTime">) => {
          (frame.direction === "in" ? positions : writes).push(
            frame.currentTime,
          );
        },
      );
      const open = async () => {
        await member.receive(() => owner.page.locator(".share-button").click());
        await member.page.waitForURL(videos[0].url, { timeout: 18000 });
        await peer().ready(videos[0], {
          delayMetadata: mode === "metadata",
          delayCanplay: mode === "canplay",
        });
      };
      if (mode === "metadata") {
        await ops.operation("share.cross-video-open", async (check) => {
          await open();
          const popup = await owner.open(s.service.url);
          await check(
            "initiator-visible",
            (await popup.view()).video === videos[0].bvid &&
              (await inspect()).room.sharedVideo?.url === videos[0].url,
          );
          await popup.close();
          await check("peer-result", member.page.url() === videos[0].url);
        });
      } else await open();
      await ops.operation(key, async (check) => {
        // Let the initial share's echo protection expire while the player
        // still lacks media. Release as soon as the second seek arrives.
        await wait(1100);
        const read = await players(owner.page, member.page);
        const from = writes.length;
        await player.control("Seek");
        await until(
          async () =>
            positions.some((t) => Math.abs(t - 5) < 0.15) &&
            (await inspect()).room.playback?.currentTime >= 5,
          "first target",
        );
        await player.control("Seek");
        await until(
          async () =>
            positions.some((t) => Math.abs(t - 10) < 0.15) &&
            (await inspect()).room.playback?.currentTime >= 10,
          "newer target",
        );
        const source = await owner.page
          .locator("video")
          .evaluate((v: HTMLVideoElement) => v.currentTime);
        await check("initiator-visible", source >= 10);
        const target = member.page.locator("video");
        const held = await target.evaluate(
          (v: HTMLVideoElement) => v.readyState,
        );
        if (held !== (mode === "metadata" ? 0 : 1))
          throw Error("Readiness gate was released early");
        await peer().fixture("release");
        await check(
          "peer-result",
          await until(
            () =>
              target.evaluate((v: HTMLVideoElement) => {
                if (v.error) throw Error(v.error.message);
                return (
                  v.paused &&
                  !v.seeking &&
                  v.readyState >= 3 &&
                  Math.abs(v.currentTime - 10) < 0.15
                );
              }),
            "latest pending snapshot " + mode,
          ),
        );
        const steady = stableWindow({
          minimum: 10 - timing.paused,
          playing: false,
          rate: 1,
          url: videos[0].url,
        });
        const pair = await until(async () => {
          const sample = await read();
          return (
            steady(sample) &&
            Math.abs(sample.member.time - 10) < timing.paused &&
            sample
          );
        }, "stable paused players after " + mode);
        const playback = (await inspect()).room.playback;
        await check(
          "no-stale-write",
          Math.abs(pair.owner.time - 10) < timing.paused &&
            playback?.playState === "paused" &&
            Math.abs(playback.currentTime - 10) < timing.paused &&
            writes.slice(from).every((t) => Math.abs(t - 10) < timing.paused),
        );
      });
    },
  );
});

export const autoNext = scenario("auto-next", ["REQ-F025"], async (s) => {
  const { owner, member, player, peer, ops } = s;
  const season = videos.find((v) => v.kind === "bangumi-ss")!;
  const next = videos.find((v) => v.kind === "multi-p")!;
  const inspect = await s.room(season);
  await player.control("Play");
  await owner.page.waitForFunction(
    () => document.querySelector("video")!.currentTime > 0.25,
  );
  await member.receive(() => owner.page.locator(".share-button").click());
  await member.page.waitForURL(destination(season).url);
  await peer().ready(season, { joiningPlayback: true });
  const initial = await inspect();
  const sharer = initial.room.sharedVideo.sharedByMemberId;
  if (!sharer || sharer !== initial.room.ownerMemberId)
    throw Error("No confirmed owner share");
  await ops.operation(
    "navigation.auto-next.peer-no-takeover",
    async (check) => {
      await peer().fixture("autoNext", "video");

      await member.page.waitForURL(videos[0].url, { timeout: 18000 });
      await check("initiator-visible", member.page.url() === videos[0].url);
      // Allow the production auto-share settle cycle to run before checking
      // that a non-sharer did not take over the room.
      const start = performance.now();
      await until(async () => {
        const shared = (await inspect()).room.sharedVideo;
        if (
          shared?.sharedByMemberId !== sharer ||
          shared.url !== destination(season).url
        )
          throw Error("Member took over during autoplay");
        return performance.now() - start >= 1500;
      }, "peer auto-next stability");
      const detail = await inspect();
      await check(
        "peer-result",
        detail.room.sharedVideo.sharedByMemberId === sharer &&
          detail.room.sharedVideo.url === destination(season).url &&
          owner.page.url() === season.url,
      );
    },
  );
  await ops.operation(
    "navigation.auto-next.owner-updates-share",
    async (check) => {
      await player.fixture("autoNext", next.kind);
      await owner.page.waitForFunction(
        () => document.querySelector("video")!.ended,
      );
      await player.control("Play");
      await owner.page.waitForURL(next.url, { timeout: 18000 });
      await check(
        "initiator-visible",
        await until(async () => {
          const shared = (await inspect()).room.sharedVideo;
          return shared.url === next.url && shared.sharedByMemberId === sharer;
        }, "owner advances from season episode"),
      );
      await member.page.waitForURL(next.url);
      await peer().ready(next, { revisited: true, joiningPlayback: true });
      await check("peer-result", member.page.url() === next.url);
    },
  );
});
