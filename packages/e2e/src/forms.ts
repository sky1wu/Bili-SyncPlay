import { until } from "../../../bench/spike/runtime.mjs";
import { scenario } from "./session.js";
import { videos, BilibiliPage } from "./site.js";

export const settings = scenario(
  "settings",
  ["REQ-F015", "REQ-F016"],
  async (s) => {
    const { owner, player, service, visible, configure, output } = s;
    await player.open(videos[0]);
    const button = owner.page.locator(".share-button");
    const p = await configure(owner);
    await p.advanced(true);
    await visible("popup.page-share-button.disable", async () => {
      await p.setButton(false);
      await button.waitFor({ state: "detached" });
      return !(await p.setting()) && (await p.savedButton(false));
    });
    await p.close();
    const again = await owner.open(service.url);
    await visible(
      "popup.page-share-button.persist-popup",
      async () => !(await again.setting()),
    );
    await again.close();
    await visible("popup.page-share-button.persist-reload", async () => {
      await owner.page.reload();
      await owner.page.waitForFunction(
        () => "__biliSyncplayNavHooked__" in window,
      );
      const popup = await owner.open(service.url);
      try {
        return !(await popup.setting()) && (await button.count()) === 0;
      } finally {
        await popup.close();
      }
    });
    const form = await owner.open(service.url);
    await form.advanced(true);
    await visible("popup.page-share-button.enable", async () => {
      await form.setButton(true);
      await button.waitFor();
      return (await form.setting()) && (await form.savedButton(true));
    });
    await owner.context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await visible("clipboard.copy-log", () => form.copyLogs());
    await form.advanced(false);
    await form.create();
    await visible("clipboard.copy-invite", async () => {
      const invite = await form.copyInvite();
      output.register(invite);
      return invite.startsWith((await form.code()) + ":");
    });
    await form.close();
  },
);

export const confirmation = scenario(
  "confirmation",
  ["REQ-F012", "REQ-F013", "REQ-F014"],
  async (s) => {
    const { owner, member, player, service, visible, configure, ops, output } =
      s;
    await player.open(videos[0]);
    const p = await configure(owner);
    await visible("share.no-room.cancel-create", async () => {
      await p.decideShare(false);
      return !(await p.view()).joined && service.trace.length === 0;
    });
    const read = await ops.operation(
      "share.no-room.confirm-create",
      async (check) => {
        await p.decideShare(true);
        await check(
          "initiator-visible",
          await until(
            async () => (await p.view()).video === videos[0].bvid,
            "share after creating",
          ),
        );
        const inspect = await service.inspect(await p.code());
        await check(
          "server-result",
          (await inspect()).room.sharedVideo?.videoId === videos[0].bvid,
        );
        return inspect;
      },
    );
    await owner.context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const invite = await p.copyInvite();
    output.register(invite);
    await p.close();
    const q = await configure(member);
    await member.receive(() => q.join(invite));
    await member.page.waitForURL(videos[0].url);
    await new BilibiliPage(member.page).ready(videos[0]);
    await player.open(videos[1]);
    const replacement = await owner.open(service.url);
    await visible("share.replace.cancel", async () => {
      await replacement.decideShare(false);
      return (
        (await replacement.view()).video === videos[0].bvid &&
        member.page.url() === videos[0].url &&
        (await read()).room.sharedVideo?.url === videos[0].url
      );
    });
    await ops.operation("share.replace.confirm", async (check) => {
      await replacement.decideShare(true);
      await check(
        "initiator-visible",
        await until(
          async () => (await replacement.view()).video === videos[1].bvid,
          "replacement confirmed",
        ),
      );
      await member.page.waitForURL(videos[1].url);
      await new BilibiliPage(member.page).ready(videos[1]);
      await check(
        "peer-result",
        (await read()).room.sharedVideo?.url === member.page.url(),
      );
    });
    await replacement.close();
    await visible("share.open-shared-video", async () => {
      await member.page.goto(videos[0].url);
      const card = await member.open(service.url);
      await card.openShared();
      return until(
        async () => (await member.active()).url === videos[1].url,
        "active shared tab",
      );
    });
  },
);
