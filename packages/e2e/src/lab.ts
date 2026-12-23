import type { RoomDetail } from "../../../server/src/admin/types.js";
import { stableWindow } from "./oracles.js";
import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { createSteppedClock } from "../../../bench/lib/weak-link.mjs";
import { link } from "./link.js";
import { setup } from "./session.js";
import { players } from "./playback.js";
import { catalog } from "./catalog.js";
import { videos } from "./site.js";
import type { Scenario } from "./runner.js";
import type { Pair } from "./oracles.js";

export type Side = "owner" | "member";
export type Lab = Awaited<ReturnType<typeof createLab>>;
export type Check = (name: string, ok: boolean) => Promise<void>;
export const video = videos[0];
export const other = (side: Side) => (side === "owner" ? "member" : "owner");
export const scope = (...ids: string[]) =>
  catalog
    .filter((o) => ids.includes(o.requirementId))
    .map((o) => o.operationKey);
export async function createLab(
  args: Parameters<Scenario["execute"]>,
  seconds: number,
) {
  const clock = createSteppedClock(4000, 0);
  const s = await setup(...args, { seconds, now: clock.now });
  const links = {
    owner: await link(s.run, s.service.wsUrl, s.owner.origin),
    member: await link(s.run, s.service.wsUrl, s.member.origin),
  };
  for (const side of ["owner", "member"] as const) {
    s.endpoints.set(s[side], links[side].url);
    s.additional.push(links[side].url.replace("ws:", "http:"));
  }
  const panel = (side: Side) => s[side].open(links[side].url);
  const control = (side: Side) => (side === "owner" ? s.player : s.peer());
  const samples: Pair[] = [];
  const observations: Record<string, unknown> = {};
  const reader = async () => {
    const read = await players(s.owner.page, s.member.page);
    return async () => {
      const pair = await read();
      samples.push(pair);
      return pair;
    };
  };
  async function share() {
    const p = await panel("owner");
    await s.member.receive(() => p.share());
    await s.member.page.waitForURL(video.url);
    await s.peer().ready(video);
    await until(
      async () => (await p.view()).video === video.bvid,
      "owner shared",
    );
    await p.close();
    await until(
      () =>
        links.member.packets.some(
          (f) =>
            !f.up &&
            f.type === "room:state" &&
            f.sharer &&
            f.state === "paused",
        ),
      "initial share snapshot",
    );
  }
  async function start(): Promise<() => Promise<RoomDetail>> {
    const inspect = await s.room();
    await share();
    const read = await reader();
    const steady = stableWindow({ url: video.url, rate: 1, playing: false });
    await until(async () => steady(await read()), "initial paused hydration");
    return inspect;
  }
  return {
    ...s,
    links,
    clock,
    panel,
    control,
    share,
    start,
    samples,
    reader,
    observations,
  };
}

export function experiment(
  id: string,
  keys: string[],
  work: (lab: Lab) => Promise<void>,
  seconds = 40,
): Scenario {
  return {
    id,
    sensitive: true,
    async execute(...args) {
      const lab = await createLab(args, seconds);
      try {
        await work(lab);
        if (keys.length) lab.ops.finish(keys);
        else assert.equal(id, "memory-restart");
      } finally {
        await lab.ops.save();
        await lab.output.json("playback", {
          samples: lab.samples,
          observations: lab.observations,
        });
        const trace = (side: Side) =>
          lab.links[side].packets.map((p) => ({
            ...p,
            name: undefined,
            type: p.type.replaceAll(":", "/"),
          }));
        await lab.output.json("server", {
          events: lab.server.events,
          owner: trace("owner"),
          member: trace("member"),
        });
        for (const side of ["owner", "member"] as const)
          if (!lab[side].page.isClosed())
            await lab.output.capture(lab[side].page, side);
      }
    },
  };
}
