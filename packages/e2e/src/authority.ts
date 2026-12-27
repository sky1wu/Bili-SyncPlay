import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { experiment, video } from "./lab.js";
import { drive } from "./control.js";
import { memberOf, steadyFor } from "./lifecycle.js";
import { matchesRoom, stableWindow, timing } from "./oracles.js";
import { connectSeed } from "./seed.js";
import { isPlaybackFrame, type Packet } from "./link.js";

export const membership = experiment(
  "membership",
  [
    "room.member.join",
    "room.member.leave",
    "room.leave.explicit-no-reuse",
    "ownership.new-member-join",
    "ownership.owner-leave",
    "concurrency.switch-room",
  ],
  async (l) => {
    const inspect = await l.start();
    const original = await inspect(),
      first = memberOf(original);
    const panel = await l.panel("owner");
    await l.owner.context.grantPermissions([
      "clipboard-read",
      "clipboard-write",
    ]);
    const invite = await panel.copyInvite();
    l.output.register(invite);
    l.output.register(invite.split(":")[1]);
    const peer = await l.panel("member");
    await l.ops.operation("room.member.leave", async (check) => {
      await peer.leave();
      await check("initiator-visible", !(await peer.view()).joined);
      await check(
        "peer-result",
        await until(
          async () =>
            (await panel.view()).members.length === 1 &&
            (await inspect()).members.length === 1,
          "member left",
        ),
      );
    });
    const member = await l.ops.operation("room.member.join", async (check) => {
      await peer.join(invite);
      await until(
        () =>
          l.links.member.packets.filter((p) => p.type === "room:joined")
            .length === 2,
        "member rejoined",
      );
      await check(
        "peer-result",
        await until(
          async () => (await panel.view()).members.length === 2,
          "membership updated",
        ),
      );
      const current = await l.panel("member");
      await check(
        "initiator-visible",
        await until(async () => {
          const view = await current.view();
          return view.joined && view.connected && view.members.length === 2;
        }, "joined in popup"),
      );
      return current;
    });
    const after = await inspect(),
      now = memberOf(after);
    await l.ops.operation("room.leave.explicit-no-reuse", async (check) => {
      await check("initiator-visible", (await member.view()).joined);
      await check(
        "server-result",
        after.members.length === 2 &&
          now.memberId !== first.memberId &&
          now.sessionId !== first.sessionId,
      );
    });
    await l.ops.operation("ownership.new-member-join", async (check) => {
      const frame = l.links.member.packets
        .filter((f) => f.type === "room:state")
        .at(-1)!;
      assert.ok(
        frame.sharer === original.room.ownerMemberId &&
          frame.members === 2 &&
          frame.name,
      );
      const joined = await member.view();
      await check(
        "initiator-visible",
        joined.owner?.includes(frame.name) === true &&
          joined.video === video.bvid,
      );
      await check("peer-result", (await panel.view()).owner === joined.owner);
    });
    await l.ops.operation("ownership.owner-leave", async (check) => {
      await panel.leave();
      await check("initiator-visible", !(await panel.view()).joined);
      await check(
        "peer-result",
        await until(async () => {
          const view = await member.view();
          const packet = l.links.member.packets
            .filter((f) => f.type === "room:state")
            .at(-1);
          return (
            view.members.length === 1 &&
            packet?.sharer === now.memberId &&
            view.owner?.includes(now.displayName)
          );
        }, "owner transferred"),
      );
    });
    await l.ops.operation("concurrency.switch-room", async (check) => {
      // The first owner has just left. Prepare a new, empty room while a
      // fixture member can still update the original room.
      await panel.create();
      const next = await panel.inviteFromPopup();
      l.output.register(next);
      l.output.register(next.split(":")[1]);
      const inspectNext = await l.service.inspect(await panel.code());
      const guest = await connectSeed(l.service.wsUrl, l.owner.origin);
      l.run.defer(guest.close);
      const old = await guest.join(
        original.room.roomCode,
        invite.split(":")[1],
        "Guest",
      );
      const network = l.links.member;
      const delay = 1500;
      network.delay(delay);
      const start = network.packets.length;
      await guest.playback(old, video.url, 5, 1);
      const pending: Packet = await until(
        () =>
          network.packets
            .slice(start)
            .find(
              (p) =>
                !p.up &&
                isPlaybackFrame(p) &&
                p.actor === old.memberId &&
                p.position === 5 &&
                !p.sent,
            ),
        "queued playback from old room",
      );
      network.delay();
      await member.leave();
      await member.join(next);
      const joined: Packet = await until(
        () =>
          network.packets
            .slice(start)
            .find(
              (p) =>
                !p.up &&
                p.type === "room:joined" &&
                p.sent &&
                p.connection !== pending.connection,
            ),
        "new membership",
      );
      await check(
        "old-frame-pending",
        !pending.sent && joined.sent < pending.at + delay,
      );
      const fresh: typeof original = await until(async () => {
        const detail = await inspectNext();
        return (
          detail.members.length === 2 &&
          matchesRoom(await member.view(), detail, null) &&
          detail
        );
      }, "empty replacement room");
      await check(
        "initiator-visible",
        fresh.room.roomCode !== original.room.roomCode &&
          fresh.members.every((m) => m.memberId !== now.memberId),
      );
      await check(
        "peer-result",
        await until(
          async () => matchesRoom(await panel.view(), fresh, null),
          "new room roster",
        ),
      );
      await until(
        () => performance.now() >= pending.at + delay,
        "old delivery deadline",
      );
      await steadyFor(async () => {
        const current = await inspectNext();
        return (
          !pending.sent &&
          !current.room.playback &&
          matchesRoom(await member.view(), current, null)
        );
      }, "old room leaked across a switch");
      const previous = await inspect();
      await check(
        "stability-window",
        previous.members.length === 1 &&
          previous.members[0].memberId === old.memberId &&
          previous.room.playback?.currentTime === 5 &&
          !network.packets
            .slice(start)
            .some(
              (p) =>
                p.up && ["playback:update", "video:share"].includes(p.type),
            ),
      );
    });
    await member.close();
    await panel.close();
  },
);
const concurrentKey = "concurrency.near-simultaneous-authority";
export const concurrent = experiment(
  "concurrent",
  [concurrentKey],
  async (l) => {
    const inspect = await l.start();
    const { owner, member } = l.links;
    const read = await l.reader();
    await l.ops.operation(concurrentKey, async (check) => {
      owner.delay(300);
      member.delay(300);
      const start = performance.now();
      await Promise.all([l.player.control("Play"), l.peer().control("Seek")]);
      const first = (side: typeof owner) =>
        side.packets.find(
          (p) => p.up && p.type === "playback:update" && p.at >= start,
        );
      await until(() => first(owner) && first(member), "two actors");
      const a = first(owner)!,
        b = first(member)!;
      assert.ok(
        a.actor !== b.actor &&
          a.state === "playing" &&
          b.position! >= 4.9 &&
          b.intent === "explicit-seek" &&
          Math.abs(a.at - b.at) < 300,
      );
      const local = await read();
      await check(
        "initiator-visible",
        !local.owner.paused && local.member.time >= 4.9,
      );
      owner.delay();
      member.delay();
      const authoritative = await until(async () => {
        const state = (await inspect()).room.playback;
        return (
          state &&
          state.actorId === b.actor &&
          state.currentTime >= 4.9 &&
          state
        );
      }, "seek owns timeline");
      const steady = stableWindow({
        playing: authoritative.playState === "playing",
        rate: 1,
        minimum: 4.8,
        url: video.url,
      });
      const final = await until(async () => {
        const p = await read();
        return steady(p) && p;
      }, "authoritative position");
      await check(
        "peer-result",
        final.owner.time >= 4.8 &&
          final.member.time >= 4.8 &&
          (await inspect()).room.playback!.currentTime >= 4.8,
      );
    });
  },
);

const staleKey = "concurrency.reject-late-old-actor";
export const superseded = experiment("superseded", [staleKey], async (l) => {
  const inspect = await l.room();
  const worker = l.member.context.serviceWorkers()[0];
  // Hold only the resolution of Chrome's real tab creation. The document
  // loads and hydrates while the first room:state handler is still awaiting it.
  await worker.evaluate(`(()=>{
 const create=chrome.tabs.create.bind(chrome.tabs);
 chrome.tabs.create=async options=>{
   chrome.tabs.create=create;
   const tab=await create(options);
   await new Promise(resolve=>self.releaseTab=resolve);
   return tab;
 };
 })()`);
  await l.ops.operation(staleKey, async (check) => {
    try {
      await l.share();
      await until(
        () => worker.evaluate("typeof self.releaseTab==='function'"),
        "tab await",
      );
      const read = await l.reader();
      const steady = stableWindow({ playing: false, rate: 1, url: video.url });
      await until(async () => steady(await read()), "old actor hydrated");
      const action = await drive(l, "member", "Seek", false, 1);
      const initial = l.links.owner.packets.find(
        (f) => f.type === "video:share",
      )!;
      assert.ok(
        initial.actor !== action.frame.actor &&
          (await inspect()).room.playback?.actorId === action.frame.actor,
      );
      await check(
        "initiator-visible",
        action.end.member.paused &&
          Math.abs(action.end.member.time - 5) <= timing.paused,
      );
      await worker.evaluate("releaseTab()");
      const p = await l.panel("member");
      await until(() => p.superseded(), "superseded snapshot discarded");
      await p.close();
      await steadyFor(async () => {
        const pair = await read();
        return (
          Math.abs(pair.owner.time - 5) <= timing.paused &&
          Math.abs(pair.member.time - 5) <= timing.paused &&
          pair.member.paused &&
          pair.owner.paused
        );
      }, "stale actor rewound player");
      assert.equal(
        (await inspect()).room.playback?.actorId,
        action.frame.actor,
      );
      const final = await read();
      await check(
        "peer-result",
        final.owner.paused && Math.abs(final.owner.time - 5) <= timing.paused,
      );
    } finally {
      await worker.evaluate("self.releaseTab?.()");
    }
  });
});
