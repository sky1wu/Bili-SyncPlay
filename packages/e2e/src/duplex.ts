import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { experiment, other, scope, video, type Lab } from "./lab.js";
import { controls, drive, verifyControl } from "./control.js";
import { verifyPausedScrub } from "./paused-scrub.js";
import { stableWindow } from "./oracles.js";

const events = {
  play: ["play", "playing", "timeupdate"],
  seek: ["seeking", "seeked"],
  "set-rate": ["ratechange"],
  pause: ["pause"],
};
const convergence = {
  play: ["playing-state", "playing-position"],
  seek: ["seeked-position"],
  "set-rate": ["playing-rate"],
  pause: ["paused-position"],
};
export const duplex = (["owner", "member"] as const).map((side) => {
  const prefix = side === "owner" ? "playback.user." : "playback.member.";
  const keys = scope("REQ-F021", "REQ-F022", "REQ-F023").filter(
    (k) =>
      (k.startsWith(prefix) && !k.endsWith("hold-fast-forward")) ||
      (side === "owner" &&
        (k.includes(".converge.") ||
          (k.includes(".remote-event.") &&
            Object.values(events).flat().includes(k.split(".").at(-1)!)))),
  );
  return experiment("duplex-" + side, keys, async (l) => {
    const inspect = await l.start();
    if (side === "owner") await verifyPausedScrub(l, inspect);
    for (const [name, button, playing, rate] of controls) {
      const page = l[other(side)].page;
      const index: number = await page.evaluate("audit.events.length");
      await l.ops.operation(prefix + name, async (check) => {
        const result = await drive(l, side, button, playing, rate);
        await verifyControl(check, result);
        if (side !== "owner") return;
        const observed: string[] = await page.evaluate(
          "audit.events.slice(" + index + ")",
        );
        l.observations[name] = observed;
        for (const event of events[name])
          await l.ops.operation(
            "playback.remote-event." + event,
            async (proof) => {
              assert.ok(observed.includes(event), "no remote " + event);
              await verifyControl(proof, result);
            },
          );
        for (const kind of convergence[name])
          await l.ops.operation("playback.converge." + kind, (proof) =>
            verifyControl(proof, result),
          );
      });
    }
  });
});

async function waitSteady(l: Lab, playing: boolean) {
  const read = await l.reader();
  const steady = stableWindow({ playing, rate: 1, url: video.url });
  return until(async () => {
    const pair = await read();
    return steady(pair) && pair;
  }, "steady players");
}
export const buffer = experiment(
  "buffer",
  ["waiting", "stalled", "canplay", "ended"].map(
    (v) => "playback.remote-event." + v,
  ),
  async (l) => {
    await l.start();
    await drive(l, "owner", "Play", true, 1);
    const peer = l.peer();
    for (const [on, names] of [
      [true, ["waiting", "stalled"]],
      [false, ["canplay"]],
    ] as const) {
      const index: number = await peer.page.evaluate("audit.events.length");
      const start = performance.now();
      await peer.fixture("buffer", on);
      const end = await waitSteady(l, true);
      const observed: string[] = await peer.page.evaluate(
        "audit.events.slice(" + index + ")",
      );
      for (const event of names)
        await l.ops.operation(
          "playback.remote-event." + event,
          async (check) => {
            await check("initiator-visible", !end.owner.paused);
            await check(
              "peer-result",
              observed.includes(event) && !end.member.paused,
            );
            await check(
              "stability-window",
              !l.links.member.packets.some(
                (p) => p.at >= start && p.up && p.type === "playback:update",
              ),
            );
          },
        );
    }
    await peer.fixture("replace");
    await waitSteady(l, true);
    await l.ops.operation("playback.remote-event.ended", async (check) => {
      const start = performance.now();
      await until(
        () => l.owner.page.evaluate("audit.events.includes('ended')"),
        "clip ended",
        18000,
      );
      await check("initiator-visible", true);
      await check(
        "peer-result",
        await until(
          () => peer.page.evaluate("audit.events.includes('ended')"),
          "peer ended",
        ),
      );
      const end = await waitSteady(l, false);
      await check(
        "stability-window",
        end.member.time > 9 &&
          l.links.member.packets.filter(
            (f) => f.at >= start && f.up && f.type === "playback:update",
          ).length <= 2,
      );
    });
  },
  11,
);
