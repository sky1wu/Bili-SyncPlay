import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { observeContent } from "../../../bench/spike/browser.mjs";
import { drive } from "./control.js";
import { experiment, scope, video, type Lab } from "./lab.js";
import { matchesRoom, timing, stableWindow } from "./oracles.js";
import type {
  RoomDetail,
  RoomDetailMember,
} from "../../../server/src/admin/types.js";

type Inspect = () => Promise<RoomDetail>;
export const memberOf = (d: RoomDetail) =>
  d.members.find((m) => m.memberId !== d.room.ownerMemberId)!;
export async function rejoined(inspect: Inspect, original: RoomDetailMember) {
  return until(
    async () => {
      const d = await inspect();
      const restored = d.members.find((m) => m.memberId === original.memberId);
      return (
        d.members.length === 2 &&
        restored &&
        restored.sessionId !== original.sessionId &&
        d
      );
    },
    "same identity and new session",
    18000,
  );
}
export async function steadyFor(test: () => Promise<boolean>, name: string) {
  const start = performance.now();
  await until(async () => {
    assert.ok(await test(), name);
    return performance.now() - start >= timing.window;
  }, name);
}
async function restoredPause(l: Lab, since: number) {
  const read = await l.reader();
  const steady = stableWindow({ url: video.url, rate: 1, playing: false });
  const pair = await until(async () => {
    const sample = await read();
    return (
      steady(sample) &&
      Math.abs(sample.owner.time - 5) <= timing.paused &&
      Math.abs(sample.member.time - 5) <= timing.paused &&
      sample
    );
  }, "paused at restored seek position before play");
  assert.ok(
    !l.links.owner.packets.some(
      (f) => f.up && f.at >= since && f.type === "playback:update",
    ),
    "hydration echoed playback",
  );
  return pair;
}
async function reload(l: Lab) {
  const signals = await observeContent(l.owner, l.build.dir);
  const session = await l.owner.context.newCDPSession(l.owner.page);
  l.run.defer(() => session.detach());
  const documentId = async () =>
    (await session.send("Page.getFrameTree")).frameTree.frame.loaderId;
  const old = await documentId();
  return async () => {
    signals.length = 0;
    await l.owner.page.reload();
    await until(
      () => signals.some((s) => s.label === "hydrated"),
      "content room hydration",
    );
    const current = await documentId();
    l.observations.documents = { old, current };
    assert.ok(
      old && current && current !== old,
      "shared document did not change",
    );
    assert.equal(l.owner.page.url(), video.url);
    const order = signals.map((s) => s.label);
    l.observations.hydration = order;
    assert.deepEqual(order.slice(0, 3), [
      "content:get-page-share-button-settings",
      "content:get-announcement",
      "content:get-room-state",
    ]);
    return signals;
  };
}

export const background = experiment("worker", scope("REQ-F032"), async (l) => {
  const inspect = await l.start();
  const owner = (d: RoomDetail) =>
    d.members.find((m) => m.memberId === d.room.ownerMemberId)!;
  const first = owner(await inspect());
  const url = l.links.owner.url;
  const old = await l.panel("owner");
  const previous = old.documentId();
  const closed = await old.close();
  const wake = await l.owner.stop();
  const fresh = await l.owner.activePopup(url);
  const proof = await wake(fresh.signals[0]);
  l.observations.popup = proof;
  await l.ops.operation("background.terminate.recover-popup", async (check) => {
    await check(
      "old-document-gone",
      !!previous && closed?.closedDocument === previous,
    );
    await check("port-closed", closed?.portClosed === true);
    await check(
      "new-document",
      !!fresh.documentId && fresh.documentId !== previous,
    );
    await check(
      "port-first",
      proof.first === "m0:connect" && fresh.signals[1].label === "m0:query",
    );
    await check(
      "settings-restored",
      await fresh.read(
        "document.querySelector('#server-url').value===" + JSON.stringify(url),
      ),
    );
    await check("server-result", !!(await rejoined(inspect, first)));
    await fresh.check(
      "document.querySelector('#server-status').classList.contains('is-connected')",
      "restored popup",
    );
    await check(
      "initiator-visible",
      await fresh.read("!document.querySelector('#room-panel-joined').hidden"),
    );
  });
  await l.ops.operation("background.terminate.recover-room", async (check) => {
    await fresh.check(
      "document.querySelector('#shared-video-meta').textContent===" +
        JSON.stringify(video.bvid),
      "room restored",
    );
    await fresh.close();
    const d = await inspect();
    await check(
      "server-result",
      d.room.sharedVideo?.url === video.url &&
        owner(d).memberId === first.memberId,
    );
    await check(
      "initiator-visible",
      !!(await drive(l, "owner", "Seek", false, 1)),
    );
  });
  const trigger = await reload(l);
  const second = owner(await inspect());
  await l.ops.operation(
    "background.terminate.recover-message",
    async (check) => {
      const fromPage = await l.owner.stop();
      const since = performance.now();
      const signals = await trigger();
      const result = await fromPage(signals[0]);
      l.observations.content = result;
      await check(
        "settings-first",
        result.first === "content:get-page-share-button-settings",
      );
      await check(
        "hydration",
        signals.some((s) => s.label === "hydrated"),
      );
      const restored = await rejoined(inspect, second);
      assert.ok(
        Math.abs((restored.room.playback?.currentTime ?? 0) - 5) <=
          timing.paused,
      );
      const hydrated = await restoredPause(l, since);
      await check(
        "initiator-visible",
        hydrated.owner.paused &&
          Math.abs(hydrated.owner.time - 5) <= timing.paused,
      );
      const action = await drive(l, "owner", "Play", true, 1);
      await check("peer-result", action.end.member.time >= 5);
      await check(
        "no-echo",
        !l.links.owner.packets.some(
          (f) =>
            f.up &&
            f.at >= since &&
            f.at < action.start &&
            f.type === "playback:update",
        ) &&
          !l.links.member.packets.some(
            (f) => f.up && f.at >= action.start && f.type === "playback:update",
          ),
      );
    },
  );
});

export const tabReload = experiment(
  "tab-reload",
  ["recovery.tab-reload"],
  async (l) => {
    await l.start();
    await drive(l, "member", "Seek", false, 1);
    const trigger = await reload(l);
    await l.ops.operation("recovery.tab-reload", async (check) => {
      const since = performance.now();
      const signals = await trigger();
      await check("new-document", signals.length >= 4);
      await check("bound-url", l.owner.page.url() === video.url);
      const hydrated = await restoredPause(l, since);
      await check(
        "hydration",
        hydrated.owner.paused &&
          Math.abs(hydrated.owner.time - 5) <= timing.paused,
      );
      const action = await drive(l, "owner", "Play", true, 1);
      await check("initiator-visible", action.end.owner.time > 5);
      await check("peer-result", action.end.member.time > 5);
    });
  },
);

export const tabClose = experiment(
  "tab-close",
  ["recovery.shared-tab-close"],
  async (l) => {
    const inspect = await l.start();
    const first = memberOf(await inspect());
    await l.ops.operation("recovery.shared-tab-close", async (check) => {
      await l.member.closeShared();
      const count = l.member.context.pages().length;
      const p = await l.panel("member");
      await check(
        "binding-cleared",
        await until(() => p.bindingCleared(), "closed binding"),
      );
      await check("room-retained", (await p.view()).joined);
      await check("video-retained", (await p.view()).video === video.bvid);
      await p.close();
      await l.player.control("Seek");
      await until(
        async () => ((await inspect()).room.playback?.currentTime ?? 0) >= 4.9,
        "seek while closed",
      );
      await steadyFor(
        async () => l.member.context.pages().length === count,
        "no automatic tab",
      );
      await check("no-auto-tab", l.member.page.url() === "about:blank");
      const panel = await l.panel("member");
      await l.member.receive(() => panel.openShared());
      await l.member.page.waitForURL(video.url);
      await check(
        "explicit-reopen",
        (await l.member.active()).url === video.url,
      );
      await check(
        "identity-reused",
        memberOf(await inspect()).memberId === first.memberId,
      );
      const read = await l.reader();
      await check(
        "reclaimed",
        await until(
          async () => Math.abs((await read()).member.time - 5) < timing.paused,
          "reclaimed position",
        ),
      );
      const result = await drive(l, "member", "Play", true, 1);
      await check("initiator-visible", result.end.member.time > 5);
      await check("peer-result", result.end.owner.time > 5);
    });
  },
);

export const exit = experiment("exit", scope("REQ-F036"), async (l) => {
  const inspect = await l.start();
  const old = memberOf(await inspect());
  await l.ops.operation("browser.exit.no-session-recovery", async (check) => {
    const p = await l.member.reopenProfile(l.links.member.url);
    await check("initiator-visible", !(await p.view()).joined);
    const gone = async () => {
      const d = await inspect();
      return (
        d.members.length === 1 &&
        d.members.every(
          (m) => m.memberId !== old.memberId && m.sessionId !== old.sessionId,
        )
      );
    };
    await check("server-result", await until(gone, "session removed"));
    await steadyFor(
      async () => !(await p.view()).joined && (await gone()),
      "no session recovery",
    );
    await check("stability-window", l.links.member.connections === 1);
    await p.close();
  });
});

export const offline = experiment(
  "offline",
  [
    "room.reconnect.auto-reuse-identity",
    "recovery.browser-offline-online",
    "playback.relay.connection-reset",
  ],
  async (l) => {
    const inspect = await l.start();
    const original = memberOf(await inspect());
    const network = l.links.member;
    const first = network.connections;
    await drive(l, "owner", "Seek", false, 1);
    const old = network.packets.filter((p) => p.relay !== undefined).at(-1)!;
    await l.ops.operation("recovery.browser-offline-online", async (check) => {
      await l.member.context.setOffline(true);
      network.offline = true;
      network.drop();
      await check(
        "offline",
        await until(
          async () =>
            !(await l.member.page.evaluate(() => navigator.onLine)) &&
            (await inspect()).members.length === 1,
          "one offline",
        ),
      );
      const popup = await l.panel("member");
      await check(
        "retry-failed",
        await until(
          async () => network.attempts > 0 || (await popup.retried()),
          "failed retry",
          18000,
        ),
      );
      network.offline = false;
      await l.member.context.setOffline(false);
      const restored = await rejoined(inspect, original);
      await check(
        "identity-reused",
        memberOf(restored).memberId === original.memberId,
      );
      await until(
        async () => matchesRoom(await popup.view(), restored, video.bvid),
        "reconnected popup",
      );
      await check(
        "error-cleared",
        await until(() => popup.clearError(), "cleared error"),
      );
      await l.ops.operation(
        "room.reconnect.auto-reuse-identity",
        async (proof) => {
          await proof(
            "initiator-visible",
            (await popup.view()).members.length === 2,
          );
          await proof(
            "server-result",
            memberOf(restored).memberId === original.memberId &&
              memberOf(restored).sessionId !== original.sessionId,
          );
        },
      );
      await popup.close();
      await l.ops.operation(
        "playback.relay.connection-reset",
        async (proof) => {
          const fresh = network.packets.find(
            (p) =>
              p.connection > first &&
              !p.up &&
              p.type === "room:state" &&
              p.state !== undefined,
          );
          await proof(
            "fresh-first-frame",
            old.relay! > 0 && fresh?.relay === 0,
          );
          const result = await drive(l, "member", "Play", true, 1);
          await proof("initiator-visible", result.end.member.time > 5);
          await proof("peer-result", result.end.owner.time > 5);
          await proof(
            "stability-window",
            result.end.at - result.start >= timing.window,
          );
          await check("initiator-visible", !result.end.member.paused);
          await check("peer-result", !result.end.owner.paused);
        },
      );
    });
  },
);
