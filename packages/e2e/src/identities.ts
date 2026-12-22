import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { videos } from "./site.js";
import { sourceVideo, destination, pageClass } from "./routes.js";
import { scenario } from "./session.js";
import { catalog } from "./catalog.js";

const groups = [
  ["video", "bangumi"],
  ["festival", "watchlater-list", "watchlater-medialist"],
  ["favorites-list", "favorites-medialist"],
  ["collection-list", "collection-medialist"],
];
// Keep each isolated pair below the production budget of 3 shares in 10s.
export const identities = groups.map((keys, index) =>
  scenario(
    "identities-" + index,
    catalog
      .filter(
        (o) =>
          o.requirementId === "REQ-F020" &&
          keys.includes(o.operationKey.split(".")[1]),
      )
      .map((o) => o.operationKey),
    async (s) => {
      const { owner, member, player, peer, visible, ops } = s;
      const inspect = await s.room();
      const button = owner.page.locator(".share-button");
      for (const [i, v] of videos
        .filter((v) => keys.includes(pageClass(v.kind)) && v.kind !== "multi-p")
        .entries()) {
        console.log("verify", v.kind);
        const key = "page." + pageClass(v.kind) + ".";
        const src = sourceVideo(v);
        const expected = destination(src);
        await visible(key + "inject", async () => {
          await player.open(src, { revisited: i > 0 });
          return owner.page.url() === src.url;
        });
        await visible(
          key + "mount-share-button",
          async () => (await button.isVisible()) && (await button.isEnabled()),
        );
        const share = async () => {
          if (i > 0) {
            await Promise.all([
              owner.page.waitForEvent("dialog").then(async (prompt) => {
                const type = prompt.type();
                await prompt.accept();
                assert.equal(type, "confirm");
              }),
              button.click(),
            ]);
          } else await button.click();
        };
        await ops.operation(key + "share", async (check) => {
          if (i === 0) await member.receive(share);
          else await share();
          const shared = await until(async () => {
            const d = await inspect();
            return (
              d.room.sharedVideo?.videoId === expected.videoId &&
              d.room.sharedVideo
            );
          }, "server identity " + v.kind);
          const panel = await owner.open(s.service.url);
          await check(
            "initiator-visible",
            (await panel.sharedTitle()) === v.title,
          );
          await panel.close();
          await member.page.waitForURL(expected.url);
          await peer().ready(v, { revisited: i > 0 });
          await check("peer-result", member.page.url() === expected.url);
          await visible(
            key + "resolve-identity",
            async () =>
              member.page.url() === expected.url &&
              shared.url === expected.url &&
              shared.videoId === expected.videoId,
          );
          await visible(
            key + "resolve-title",
            async () =>
              shared.title === v.title &&
              (await member.page.title()) === v.title,
          );
        });
      }
    },
  ),
);
