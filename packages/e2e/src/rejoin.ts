import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { getDefaultSecurityConfig } from "../../../server/src/app.js";
import { getReconnectDelayMs } from "../../../extension/src/background/socket-manager.js";
import { drive } from "./control.js";
import { experiment, video } from "./lab.js";
import { memberOf } from "./lifecycle.js";
import type { Packet } from "./link.js";
import { matchesRoom, stableWindow, timing } from "./oracles.js";
import { connectSeed } from "./seed.js";
import { BilibiliPage, videos } from "./site.js";

// Only delivery of room:joined on this connection authorizes room writes.
// A queued downlink may have reached the relay but not the browser.
export function noEarlyWrites(packets: Packet[]) {
  return packets.every((p) => {
    if (!p.up) return p.type !== "error" || p.code === "room_full";
    return (
      p.type === "sync:ping" ||
      p.type === "room:join" ||
      packets.some(
        (q) =>
          q.connection === p.connection &&
          !q.up &&
          q.type === "room:joined" &&
          q.sent > 0 &&
          q.sent <= p.at,
      )
    );
  });
}

export function backedOff(packets: Packet[]) {
  const attempts = packets.filter((p) => p.up && p.type === "room:join");
  return (
    attempts.length >= 2 &&
    attempts.every((p) => p.sent > 0) &&
    attempts.slice(1).every((retry, i) => {
      const prior = attempts[i];
      const rejection = packets.find(
        (p) =>
          !p.up &&
          p.connection === prior.connection &&
          p.type === "error" &&
          p.code === "room_full" &&
          p.sent >= prior.sent,
      );
      // The disconnect already consumed the first backoff interval.
      return (
        rejection &&
        retry.connection !== prior.connection &&
        retry.at - rejection.sent >= getReconnectDelayMs(i + 2) - 100
      );
    })
  );
}

const key = "recovery.rejoin-full";
export const rejoinFull = experiment("rejoin-full", [key], async (l) => {
  const inspect = await l.start();
  const original = memberOf(await inspect());
  const read = await l.reader();
  const owner = await l.panel("owner");
  const [code, token] = (await owner.inviteFromPopup()).split(":");
  await owner.close();
  const capacity = getDefaultSecurityConfig().maxMembersPerRoom;
  async function add(index: number) {
    const guest = await connectSeed(l.service.wsUrl, l.owner.origin);
    l.run.defer(guest.close);
    await guest.join(code, token, "Guest" + index);
    return guest;
  }
  for (let i = 0; i < capacity - 2; i++) await add(i);
  const network = l.links.member;
  const index = network.packets.length;
  const tabs = await Promise.all(
    videos.slice(1, 5).map(() => l.member.context.newPage()),
  );
  await l.ops.operation(key, async (check) => {
    network.offline = true;
    network.drop();
    await until(
      async () => (await inspect()).members.length === capacity - 1,
      "vacant seat",
    );
    const replacement = await add(capacity);
    network.offline = false;
    await check(
      "rejected",
      await until(
        () =>
          network.packets
            .slice(index)
            .some(
              (p) =>
                !p.up &&
                p.type === "error" &&
                p.code === "room_full" &&
                p.sent > 0,
            ),
        "full-room denial",
      ),
    );
    const offline = await l.panel("member");
    const pending = await offline.view();
    await check(
      "membership-hidden",
      !pending.connected && !pending.joined && !pending.members.length,
    );
    await offline.close();

    // Four distinct pages bootstrap during backoff. A local seek must stay
    // local even while the owner changes the room's paused position.
    await Promise.all(
      tabs.map((tab, i) => new BilibiliPage(tab).open(videos[i + 1])),
    );
    await l.member.page.bringToFront();
    await l.peer().control("Seek");
    await l.player.control("Seek");
    await until(
      async () => (await inspect()).room.playback?.currentTime === 5,
      "first owner seek",
    );
    await l.player.control("Seek");
    await check(
      "local-only",
      await until(async () => {
        const pair = await read();
        return (
          pair.member.time === 5 &&
          pair.owner.time === 10 &&
          (await inspect()).room.playback?.currentTime === 10
        );
      }, "isolated seek and two room updates"),
    );
    await Promise.all(tabs.map((tab) => tab.close()));
    replacement.close();
    const restored = await until(
      async () => {
        const detail = await inspect();
        return (
          detail.members.length === capacity &&
          detail.members.some(
            (m) =>
              m.memberId === original.memberId &&
              m.sessionId !== original.sessionId,
          ) &&
          detail
        );
      },
      "same member admitted after a seat is freed",
      18000,
    );
    const popup = await l.panel("member");
    await check(
      "identity-reused",
      await until(
        async () =>
          matchesRoom(await popup.view(), restored, video.bvid) &&
          (await popup.clearError()),
        "restored roster without errors",
      ),
    );
    await popup.close();
    const steady = stableWindow({
      url: video.url,
      rate: 1,
      playing: false,
      minimum: 10 - timing.paused,
    });
    await check(
      "stability-window",
      await until(async () => {
        const pair = await read();
        return (
          steady(pair) &&
          Math.abs(pair.member.time - 10) <= timing.paused &&
          (await inspect()).room.playback?.currentTime === 10
        );
      }, "fresh paused room position"),
    );
    const attempts = network.packets.slice(index);
    l.observations.rejoin = {
      tabs: tabs.length,
      membershipHidden: !pending.joined,
      joins: attempts
        .filter((p) => p.up && p.type === "room:join")
        .map((p) => p.at),
      errors: attempts
        .filter((p) => !p.up && p.type === "error")
        .map((p) => p.code),
    };
    await check("backoff", backedOff(attempts));
    await check("no-early-writes", noEarlyWrites(attempts));
    const forward = await drive(l, "owner", "Seek", false, 1);
    await check(
      "peer-result",
      Math.abs(forward.end.member.time - 15) < timing.paused,
    );
    const reverse = await drive(l, "member", "Seek", false, 1);
    await check(
      "initiator-visible",
      Math.abs(reverse.end.owner.time - 20) < timing.paused,
    );
    assert.equal((await inspect()).room.playback?.currentTime, 20);
  });
});
