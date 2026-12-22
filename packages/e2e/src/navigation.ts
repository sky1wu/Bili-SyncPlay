import { scenario } from "./session.js";
import { videos } from "./site.js";
import { destination, sourceVideo } from "./routes.js";

export const navigation = scenario(
  "navigation",
  ["REQ-F027", "REQ-F026"],
  async (s) => {
    const { player, owner, visible, ops, member, peer } = s;
    const [video, multi] = videos;
    const inspect = await s.room();
    await member.receive(() => owner.page.locator(".share-button").click());
    await member.page.waitForURL(video.url);
    await peer().ready(video);

    const updates: string[] = [];
    await owner.watchPlayback((frame: { direction: string }) => {
      if (frame.direction === "out") updates.push(frame.direction);
    });
    const peerVideo = member.page.locator("video");
    const noWrite = async () =>
      (await inspect()).room.sharedVideo?.url === video.url &&
      (await peerVideo.evaluate(
        (el: HTMLVideoElement) => el.paused && el.currentTime < 0.5,
      ));
    const local = async (name: string, action: () => Promise<boolean>) =>
      ops.operation("navigation.non-shared." + name, async (check) => {
        await check("initiator-visible", await action());
        await check("peer-result", await noWrite());
      });
    await local("load-paused", async () => {
      // A genuine manual SPA selection must never auto-share. Simulate the
      // site's own autoplay on selection so a player that starts paused
      // cannot satisfy the load-pause check by accident.
      await owner.page.locator("#manual-next").click();
      await owner.page.waitForURL(multi.url);
      await owner.page.waitForFunction(
        "audit.events.includes('play') && audit.events.includes('pause') && document.querySelector('video').paused",
      );
      return owner.page
        .locator("video")
        .evaluate((v: HTMLVideoElement) => v.paused);
    });
    await local("manual-local-play", async () => {
      await player.control("Play");
      await owner.page.waitForFunction(
        () => document.querySelector("video")!.currentTime > 0.4,
      );
      return owner.page.url() === multi.url;
    });
    await local("no-room-write", async () => {
      await owner.page.waitForFunction(
        () => document.querySelector("video")!.currentTime > 2.5,
      );
      const room = (await inspect()).room;
      return (
        room.playback?.playState === "paused" &&
        room.playback.currentTime < 0.5 &&
        !updates.length
      );
    });
    await player.control("Pause");
    const inspectIdentity = async (target: typeof video) => {
      const info = await owner.open(s.service.url);
      try {
        return await info.inspectShare(
          destination(target).videoId,
          target.title,
        );
      } finally {
        await info.close();
      }
    };
    for (const target of videos.slice(1)) {
      const src = sourceVideo(target);
      await visible("navigation.identity." + target.kind, async () => {
        await player.open(src, { revisited: true });
        if (!(await inspectIdentity(src))) return false;
        if (src.kind.endsWith("-list") || src.kind.endsWith("-medialist")) {
          await owner.page.evaluate(() =>
            history.replaceState({}, "", location.pathname),
          );
          const p = await owner.open(s.service.url);
          try {
            return await p.expectUnavailable();
          } finally {
            await p.close();
          }
        }
        if (src.kind === "bangumi-ep") {
          // The new address outranks the old highlighted episode, globals and titles.
          await owner.page.evaluate((epId) => {
            const stale = document.createElement("li");
            stale.className = "active";
            stale.setAttribute("data-ep-id", String(epId));
            stale.textContent = document.title;
            document.body.append(stale);
            history.pushState({}, "", "/bangumi/play/ep990");
          }, src.epId);
          const p = await owner.open(s.service.url);
          try {
            return await p.inspectShare("ep990", "ep990");
          } finally {
            await p.close();
          }
        }
        if (src.kind === "bangumi-ss") {
          await owner.page.evaluate(
            `window.__INITIAL_STATE__.epInfo={epId:991,cid:999,title:"Next episode"}`,
          );
          const p = await owner.open(s.service.url);
          try {
            return await p.inspectShare("ep991", "Next episode");
          } finally {
            await p.close();
          }
        }
        return true;
      });
    }
    const nav = async (
      key: string,
      go: () => Promise<unknown>,
      target: typeof video,
    ) => {
      await visible("navigation.identity." + key, async () => {
        await go();
        await owner.page.waitForURL(target.url);
        await player.ready(target, { revisited: true });
        return inspectIdentity(target);
      });
    };
    await player.open(multi, { revisited: true });
    const episode = videos[2];
    await nav("spa", () => player.fixture("navigate", episode.kind), episode);
    await nav("history-back", () => owner.page.goBack(), multi);
    await nav("history-forward", () => owner.page.goForward(), episode);
    await nav(
      "rapid-switch",
      () =>
        owner.page.evaluate(
          `["multi-p","video","bangumi-ss","favorites-list"].forEach(k=>window.fixture.navigate(k))`,
        ),
      videos[7],
    );
  },
);
