import assert from "node:assert/strict";
import type { RoomDetail } from "../../../server/src/admin/types.js";
import { sampleClip } from "../../../bench/spike/clip.mjs";
import { until } from "../../../bench/spike/runtime.mjs";
import { buildExtension } from "./build.js";
import { firefoxDriver } from "./firefox-driver.js";
import { FirefoxEvents } from "./firefox-events.js";
import {
  coldFirefox,
  configureFirefox,
  firefoxPlayer,
  joined,
  packageFirefox,
  readyFirefox,
  shareFirefox,
} from "./firefox-page.js";
import { firefoxCertificates, firefoxSite } from "./firefox-site.js";
import { operations } from "./operations.js";
import { stableWindow, timing, type Pair } from "./oracles.js";
import { pairSampler, expectEventually } from "./playback.js";
import type { Scenario } from "./runner.js";
import { prepareServer } from "./server.js";
import { videos } from "./site.js";
import { controls, smokeRequirements } from "./smoke.js";
import { windowsProfile } from "./windows-browser.js";
import { requireCleanCheckout } from "./windows-local.js";

const id = "windows-firefox-sync";
const video = videos[0];
const roles = ["owner", "member"] as const;

export const firefoxSync: Scenario = {
  id,
  sensitive: true,
  cleanupTimeoutMs: 45000,
  async execute(run, output, metadata) {
    requireCleanCheckout(metadata.commit);
    metadata.product = "Mozilla Firefox";
    metadata.scope = "manual-dual-client-sync";
    metadata.loader = "temporary-xpi";
    metadata.diagnostics =
      "BiDi event labels and video-only screenshots; no raw trace or HAR";
    const server = await prepareServer(run, false, (value) =>
      output.register(value),
    );
    const build = await buildExtension(run, "firefox", server.bootstrap);
    const archive = await packageFirefox(run, build, server.bootstrap);
    metadata.extensionSha256 = archive.sha;
    const logs = { owner: new FirefoxEvents(), member: new FirefoxEvents() };
    const samples: Pair[] = [];
    const observations: Record<string, unknown> = {};
    const eventPage: Record<string, string[]> = {};
    const { operation, save, finish } = operations(run, output, metadata, id);
    try {
      const clip = await sampleClip(run.runtime, 45);
      if (typeof clip !== "string")
        throw Error("Expected a single WebM fixture");
      const homes = [
        await windowsProfile("firefox", run, "owner"),
        await windowsProfile("firefox", run, "member"),
      ];
      const keys = await output.step("profile-ca", () =>
        firefoxCertificates(run),
      );
      const fixtures = [
        await firefoxSite(run, keys, clip),
        await firefoxSite(run, keys, clip),
      ];
      const start = async (index: 0 | 1) => {
        const role = roles[index];
        await archive.verify();
        return output.step(role, () =>
          firefoxDriver(
            run,
            role,
            homes[index],
            fixtures[index],
            archive.xpi,
            logs[role],
          ),
        );
      };
      const owner = await start(0);
      metadata.browser = owner.version;
      const member = await start(1);
      assert.equal(member.version, owner.version);
      assert.notEqual(owner.origin, member.origin);
      const origins = [owner.origin, member.origin];
      metadata.origins = origins;
      const service = await server.start(origins);
      const url = service.url.replace("127.0.0.1", "localhost");
      metadata.port = new URL(url).port;
      output.notePopup();
      await output.step("configure-owner", () =>
        configureFirefox(owner, server.bootstrap, url),
      );
      const { inspect, invite } = await operation(
        "room.create",
        async (check) => {
          await owner.click("#create-room");
          eventPage.owner = await joined(owner, 1);
          const code = await owner.script(
            "return document.querySelector('#room-status').textContent",
          );
          const token = await owner.script(
            "return browser.runtime.sendMessage({type:'popup:get-state'}).then(r=>r.payload.joinToken)",
          );
          assert.ok(typeof token === "string" && token.length);
          const invite = code + ":" + token;
          output.register(invite);
          output.register(token);
          const inspect: () => Promise<RoomDetail> =
            await service.inspect(code);
          const detail = await inspect();
          await check("initiator-visible", code === detail.room.roomCode);
          await check(
            "server-result",
            detail.members.length === 1 &&
              detail.members[0].origin === owner.origin,
          );
          return { inspect, invite };
        },
      );
      await output.step("configure-member", () =>
        configureFirefox(member, server.bootstrap, url),
      );
      await operation("room.join-button", async (check) => {
        await member.fill("#room-code", invite);
        await member.click("#join-room");
        eventPage.member = await joined(member, 2);
        const detail = await inspect();
        await check(
          "initiator-visible",
          await member.script(
            "return document.querySelector('#room-status').textContent===arguments[0]",
            detail.room.roomCode,
          ),
        );
        await check(
          "server-result",
          detail.members.length === 2 &&
            origins.every((origin) =>
              detail.members.some((m) => m.origin === origin),
            ),
        );
      });
      await server.closeBootstrapSink();
      assert.equal(server.unexpectedRequests, 0);
      assert.ok(service.matchesHandshakes({ url }, { url }));
      const initialTabs = await member.handles();
      assert.equal(initialTabs.length, 1);
      const popup = initialTabs[0];
      await owner.navigate(video.url);
      await readyFirefox(owner);
      await operation("page.video.share", async (check) => {
        await shareFirefox(owner);
        const shared = await expectEventually(
          () =>
            owner.script(
              "return [...document.body.children].some(e=>[...e.shadowRoot?.querySelectorAll('.toast')??[]].some(t=>t.getClientRects().length && /Current page video synced|已同步当前页视频/.test(t.textContent)))",
            ),
          "share toast",
        );
        const tab = await expectEventually(
          async () => (await member.handles()).find((h) => h !== popup),
          "shared tab",
        );
        await member.select(tab);
        await readyFirefox(member);
        const { room } = await inspect();
        assert.equal(room.sharedVideo?.sharedByMemberId, room.ownerMemberId);
        await check(
          "initiator-visible",
          shared && room.sharedVideo?.url === video.url,
        );
        await check(
          "peer-result",
          await member.script("return location.href===arguments[0]", video.url),
        );
      });
      // Capture only the synthetic video rectangle. Extension UI, inputs,
      // invite strings and transient toasts stay outside the diagnostic.
      for (const [i, client] of [owner, member].entries()) {
        const role = roles[i];
        await until(() => logs[role].ready(), "Firefox fixture responses");
        assert.ok(fixtures[i].hits.video > 0 && fixtures[i].hits.api > 0);
        await output.storeMasked(role, await client.image());
      }
      observations.beforePlay = {
        owner: await coldFirefox(owner),
        member: await coldFirefox(member),
      };
      const read = pairSampler(
        () => firefoxPlayer(owner),
        () => firefoxPlayer(member),
      );
      for (const control of controls) {
        await operation("playback.user." + control.name, async (check) => {
          const before = await read();
          samples.push(before);
          const previous = (await inspect()).room.playback;
          const minimum =
            control.name === "seek" ? before.owner.time + 4 : undefined;
          const stable = stableWindow({
            ...control,
            url: video.url,
            minimum,
            seekFrom: control.name === "seek" ? before : undefined,
          });
          await owner.click("#" + control.button.toLowerCase());
          const stablePair = await expectEventually(
            async () => {
              const pair = await read();
              samples.push(pair);
              return stable(pair) && pair;
            },
            "Firefox " + control.name,
            minimum === undefined ? timing.timeout : timing.seekTimeout,
          );
          const last = samples.at(-1)!;
          const { room } = await inspect();
          const p = room.playback;
          assert.ok(
            p &&
              p.actorId === room.ownerMemberId &&
              p.seq > (previous?.seq ?? -1) &&
              p.playState === (control.playing ? "playing" : "paused") &&
              p.playbackRate === control.rate &&
              p.currentTime >= (minimum ?? 0),
          );
          observations[control.name] = {
            seq: p.seq,
            time: p.currentTime,
            rate: p.playbackRate,
            state: p.playState,
          };
          await check(
            "initiator-visible",
            last.owner.paused !== control.playing &&
              last.owner.rate === control.rate,
          );
          await check(
            "peer-result",
            last.member.paused !== control.playing &&
              last.member.rate === control.rate,
          );
          await check(
            "stability-window",
            stablePair === last && p.seq > (previous?.seq ?? -1),
          );
        });
      }
      await operation("room.leave", async (check) => {
        await member.select(popup);
        await member.click("#leave-room");
        await check(
          "initiator-visible",
          await expectEventually(
            () =>
              member.script(
                "return !document.querySelector('#room-panel-idle').hidden",
              ),
            "left",
          ),
        );
        await check(
          "server-result",
          await expectEventually(
            async () => (await inspect()).members.length === 1,
            "member left",
          ),
        );
      });
      observations.fixture = fixtures.map((f) => f.hits);
      for (const [i, client] of [owner, member].entries()) {
        const role = roles[i];
        await until(() => logs[role].ready(), "Firefox fixture responses");
        await client.finishMonitoring();
        assert.ok(
          logs[role].records.includes("geckodriver-ready") &&
            logs[role].records.includes("marionette-ready"),
        );
      }
      await archive.verify();
      finish(smokeRequirements(false, true).map((op) => op.operationKey));
    } finally {
      for (const role of roles) output.noteFirefox(role, logs[role].console);
      await output.json("webdriver", {
        eventPage,
        owner: logs.owner.records,
        member: logs.member.records,
      });
      await output.json("playback", { samples, observations });
      await output.json("server", server.events);
      await save();
      requireCleanCheckout(metadata.commit);
    }
  },
};
