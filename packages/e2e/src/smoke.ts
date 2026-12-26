import assert from "node:assert/strict";
import type { RoomDetail } from "../../../server/src/admin/types.js";
import { rejectionProbe } from "../../../bench/spike/media.mjs";
import { sampleClip } from "../../../bench/spike/clip.mjs";
import { bounded, until } from "../../../bench/spike/runtime.mjs";
import type { JourneyModel } from "./model.js";
import { catalog } from "./catalog.js";
import { launchWindows, localWindows } from "./windows-browser.js";
import { buildExtension, validateBuild } from "./build.js";
import { prepareServer } from "./server.js";
import { launchPair } from "./pair.js";
import { routeSite, BilibiliPage, videos } from "./site.js";
import { converge, players, expectEventually } from "./playback.js";
import { matchesRoom, timing, type Frame, type Pair } from "./oracles.js";
import type { Scenario } from "./runner.js";
import { operations } from "./operations.js";

const video = videos[0];
export const controls = [
  { name: "play", button: "Play", rate: 1, playing: true },
  { name: "seek", button: "Seek", rate: 1, playing: true },
  { name: "set-rate", button: "Rate", rate: 1.5, playing: true },
  { name: "pause", button: "Pause", rate: 1.5, playing: false },
] as const;

// Keep the contract independent of the action loop: removing a control must
// produce an uncovered operation, even if every remaining assertion passes.
export function smokeRequirements(late: boolean, local = false) {
  const required = [
    "room.create",
    ...(local ? [] : ["room.copy-invite"]),
    "room.join-button",
    ...(late
      ? ["room.late-join.shared-video", "room.late-join.playback-age"]
      : [
          "page.video.share",
          "playback.user.play",
          "playback.user.seek",
          "playback.user.set-rate",
          "playback.user.pause",
          "room.leave",
        ]),
  ];
  return required.map((key) => {
    const op = catalog.find((o) => o.operationKey === key);
    assert.ok(op, "Missing smoke requirement: " + key);
    return op;
  });
}

export function smoke(
  input:
    | JourneyModel
    | "journey"
    | "late-join"
    | "audible"
    | "windows-edge-sync"
    | "windows-chrome-sync",
): Scenario {
  const model = typeof input === "string" ? undefined : input;
  const id = typeof input === "string" ? input : "model";
  const target =
    id === "windows-edge-sync"
      ? "edge"
      : id === "windows-chrome-sync"
        ? "chrome"
        : undefined;
  const late = id === "late-join",
    audible = id === "audible";
  const scenario: Scenario = {
    id,
    sensitive: true,
    async execute(run, output, metadata) {
      const {
        operation: runOperation,
        finish,
        save,
      } = operations(run, output, metadata, id);
      const operation = model ? model.observe(runOperation) : runOperation;
      // Server snapshot age and the hold below must both advance through
      // wall-clock steps on the host. No browser or system clock is changed.
      const server = await prepareServer(
        run,
        !target,
        (v) => output.register(v),
        late
          ? () => Math.floor(performance.timeOrigin + performance.now())
          : undefined,
      );
      const build = await buildExtension(run, "chrome", server.bootstrap);
      if (target) metadata.extensionSha256 = build.digest;
      const { owner, member, service } = await launchPair(
        run,
        output,
        metadata,
        server,
        build,
        target ? launchWindows.bind(null, target) : undefined,
      );
      if (target) {
        assert.notEqual(owner.context, member.context);
        assert.ok(
          metadata.browser &&
            metadata.browser === member.context.browser()?.version(),
        );
        metadata.inviteSource = "popup-state";
      }
      const clip = await sampleClip(run.runtime, model ? 180 : 45);
      const frames: Frame[] = [],
        samples: Pair[] = [];
      const observations: Record<string, unknown> = {};
      let release: (() => void) | undefined;
      try {
        for (const client of [owner, member]) {
          await routeSite(client.context, clip, service.url, {
            unmuted: audible && client === member,
          });
          await client.watchPlayback((f: Frame) =>
            frames.push({ ...f, side: client === owner ? "owner" : "member" }),
          );
        }
        const player = new BilibiliPage(owner.page);
        await player.open(video);
        const a = await owner.configureAndReopen(service.url);
        const inspect: () => Promise<RoomDetail> = await operation(
          "room.create",
          async (check) => {
            await a.create();
            const code = await a.code();
            const read = await service.inspect(code);
            const detail = await read();
            await check(
              "initiator-visible",
              matchesRoom(await a.view(), detail, null),
            );
            await check("server-result", detail.members.length === 1);
            return read;
          },
        );
        let invite: string;
        if (target) {
          invite = await a.inviteFromPopup();
        } else {
          await owner.context.grantPermissions([
            "clipboard-read",
            "clipboard-write",
          ]);
          invite = await operation("room.copy-invite", async (check) => {
            const value = await a.copyInvite();
            await check("initiator-visible", value.length > 0);
            return value;
          });
        }
        output.register(invite);
        output.register(invite.split(":")[1]);
        await a.close();
        const b = await member.configureAndReopen(service.url);
        const join = () =>
          operation("room.join-button", async (check) => {
            if (late) await member.receive(() => b.join(invite));
            else await b.join(invite);
            if (late) await member.page.waitForURL(video.url);
            const joined = late ? await member.open(service.url) : b;
            const detail = await expectEventually(async () => {
              const d = await inspect();
              return d.members.length === 2 && d;
            }, "second member");
            await check("server-result", detail.members.length === 2);
            await check(
              "initiator-visible",
              await expectEventually(
                async () =>
                  matchesRoom(
                    await joined.view(),
                    detail,
                    late ? video.bvid : null,
                  ),
                "join UI",
              ),
            );
            await joined.close();
          });
        const share = async () => {
          const popup = await owner.open(service.url);
          await popup.share();
          await expectEventually(async () => {
            const detail = await inspect();
            return (
              detail.room.sharedVideo?.url === video.url &&
              matchesRoom(await popup.view(), detail, video.bvid)
            );
          }, "shared video and owner");
          await popup.close();
        };
        const room = async () => {
          const detail = await inspect();
          const left = await owner.open(service.url),
            right = await member.open(service.url);
          try {
            const views = await Promise.all([left.view(), right.view()]);
            return views.map(
              (v) =>
                matchesRoom(v, detail, video.bvid) &&
                detail.room.sharedVideo?.sharedByMemberId ===
                  detail.room.ownerMemberId,
            );
          } finally {
            await Promise.all([left.close(), right.close()]);
          }
        };
        let afterShare: RoomDetail | undefined;
        if (late) {
          await share();
          await player.verifyStart();
          await player.control("Rate");
          await player.control("Play");
          await expectEventually(async () => {
            const playback = (await inspect()).room.playback;
            return (
              playback?.playState === "playing" &&
              playback.playbackRate === 1.5 &&
              playback.currentTime > 0
            );
          }, "owner playing at 1.5x");
          release = service.holdOwnerUpdates();
          afterShare = await inspect();
          const heldAt = performance.now();
          await until(
            () => performance.now() - heldAt >= timing.lateAge,
            "age the snapshot",
          );
        } else {
          await join();
        }
        const peer = await operation(
          late ? "room.late-join.shared-video" : "page.video.share",
          async (check) => {
            if (late) await join();
            else await member.receive(share);
            await member.page.waitForURL(video.url);
            const peer = new BilibiliPage(member.page);
            await peer.ready(video, {
              joiningPlayback: late,
              unmuted: audible,
            });
            const [sender, receiver] = await room();
            await check("initiator-visible", sender);
            await check(
              "peer-result",
              receiver && member.page.url() === video.url,
            );
            return peer;
          },
        );
        await server.closeBootstrapSink();
        assert.equal(server.unexpectedRequests, 0);
        const handshake = ["/api/connection-check", "/", "upgrade"];
        assert.deepEqual(service.trace, [...handshake, ...handshake]);
        const read = await players(owner.page, member.page);
        if (audible) {
          const initial = await read();
          assert.ok(initial.owner.muted && !initial.member.muted);
          const rejection = await rejectionProbe(member);
          await player.control("Play");
          const reason = await until(rejection, "unmuted rejection");
          assert.equal(reason, "NotAllowedError");
          const sample = await read();
          assert.ok(!sample.owner.paused && sample.member.paused);
          samples.push(initial, sample);
          observations.autoplay = reason;
          return;
        }
        if (late) {
          const frame = frames.find(
            (f) =>
              f.side === "member" &&
              f.direction === "in" &&
              f.playState === "playing",
          );
          assert.ok(
            frame && frame.age !== undefined && frame.age >= timing.lateAge,
            "missing aged member snapshot",
          );
          const before = afterShare?.room.playback;
          assert.ok(
            before &&
              before.currentTime === frame.currentTime &&
              before.actorId === frame.actorId &&
              before.seq === frame.seq &&
              before.playbackRate === frame.playbackRate,
            "late join snapshot changed",
          );
          observations.aged = {
            time: before.currentTime,
            rate: before.playbackRate,
            age: frame.age,
            arrival: frame.at,
          };
          await operation("room.late-join.playback-age", async (check) => {
            const stats = await converge(
              read,
              { playing: true, rate: 1.5, url: video.url, late: frame },
              frames,
              frame.at,
              samples,
              "late join",
            );
            const last = samples.at(-1)!;
            await check(
              "initiator-visible",
              last.owner.rate === 1.5 && !last.owner.paused,
            );
            await check(
              "peer-result",
              last.member.time > frame.currentTime + 1,
            );
            await check("stability-window", stats.snapshots >= 1);
          });
        } else {
          const [ownerStart, memberStart] = await Promise.all([
            player.verifyStart(),
            peer.verifyStart(),
          ]);
          observations.beforePlay = { owner: ownerStart, member: memberStart };
          for (const c of model?.controls ?? controls) {
            await operation("playback.user." + c.name, async (check) => {
              const prior = await read();
              if ("before" in c) {
                for (const side of [prior.owner, prior.member]) {
                  assert.equal(
                    side.paused,
                    c.before.playback === "paused",
                    "Unexpected state before model action",
                  );
                  assert.equal(
                    side.rate,
                    c.before.rate,
                    "Unexpected speed before model action",
                  );
                }
              }
              const start = performance.now();
              await player.control(c.button);
              const expected = {
                ...c,
                url: video.url,
                seekFrom: c.name === "seek" ? prior : undefined,
                minimum: c.name === "seek" ? prior.owner.time + 4 : undefined,
              };
              const stats = await converge(
                read,
                expected,
                frames,
                start,
                samples,
                c.name,
              );
              observations[c.name] = stats;
              const last = samples.at(-1)!;
              await check(
                "initiator-visible",
                last.owner.rate === c.rate && last.owner.paused !== c.playing,
              );
              await check(
                "peer-result",
                last.member.rate === c.rate && last.member.paused !== c.playing,
              );
              await check(
                "stability-window",
                stats.updates > 0 && stats.snapshots > 0,
              );
            });
          }
          await operation("room.leave", async (check) => {
            const left = await owner.open(service.url),
              right = await member.open(service.url);
            assert.equal((await left.view()).members.length, 2);
            await right.leave();
            await check("initiator-visible", !(await right.view()).joined);
            const detail = await expectEventually(async () => {
              const d = await inspect();
              return d.members.length === 1 && d;
            }, "leave on server");
            await check("server-result", detail.members.length === 1);
            await expectEventually(
              async () => matchesRoom(await left.view(), detail, video.bvid),
              "owner received leave",
            );
            await Promise.all([left.close(), right.close()]);
          });
        }
        if (target) await validateBuild(run, build, "chrome", server.bootstrap);
        finish(
          model?.finish() ??
            smokeRequirements(late, !!target).map((o) => o.operationKey),
        );
      } finally {
        release?.();
        await save();
        // Before sharing, the member can still be on its initial empty tab.
        // Record absence explicitly instead of inventing a second player.
        const snapshot = async (page: typeof owner.page) =>
          bounded(
            page.evaluate(() => {
              const v = document.querySelector("video");
              const at = performance.now();
              if (!v) return { at, media: false };
              return {
                at,
                media: true,
                url: location.origin + location.pathname,
                time: v.currentTime,
                rate: v.playbackRate,
                paused: v.paused,
                ready: v.readyState,
                seeking: v.seeking,
                muted: v.muted,
              };
            }),
            "early media sample",
            3000,
          ).catch(() => ({ unavailable: true }));
        if (!samples.length) {
          const start = performance.now();
          const [left, right] = await Promise.all([
            snapshot(owner.page),
            snapshot(member.page),
          ]);
          const duration = performance.now() - start;
          observations.beforeShare = {
            at: start + duration / 2,
            duration,
            owner: left,
            member: right,
          };
        }
        await output.json("playback", { samples, frames, observations });
        await output.json("server", server.events);
        await output.capturePair(owner.page, member.page);
      }
    },
  };
  return target
    ? localWindows(target, "manual-dual-client-sync", scenario.execute)
    : scenario;
}
