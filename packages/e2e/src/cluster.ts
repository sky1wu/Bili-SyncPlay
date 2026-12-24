import assert from "node:assert/strict";
import { until } from "../../../bench/spike/runtime.mjs";
import { node, cluster } from "./nodes.js";
import { experiment, video } from "./lab.js";
import { drive } from "./control.js";
import { showsSharer } from "./oracles.js";
import type { Packet } from "./link.js";

const restartKey = "recovery.server-restart";
export const restart = experiment("restart", [restartKey], async (l) => {
  const { a, store, original, owner } = await cluster(l, "redis");
  const p = await l.panel("member");
  const { member, owner: host } = l.links;
  await l.ops.operation(restartKey, async (check) => {
    await drive(l, "owner", "Seek", false, 1);
    await a.stop();
    await p.error(/maintenance|维护/);
    assert.ok(
      member.closes.some((c) => c.maintenance) &&
        host.closes.some((c) => c.maintenance),
    );
    await check("maintenance", !(await p.clearError()));
    const b = await node(l, "replacement", store, a.port);
    await check("new-process", b.pid !== a.pid && b.url === a.url);
    const frame = await until(
      () =>
        member.packets.find(
          (f) =>
            f.connection > 1 &&
            f.type === "room:state" &&
            f.members === 2 &&
            f.sharer === owner,
        ),
      "fresh full room",
      20000,
    );
    assert.ok(frame.sent > 0);
    await check(
      "fresh-room",
      await until(async () => {
        const current = await p.view();
        return (
          current.connected &&
          current.joined &&
          current.video === video.bvid &&
          current.members.length === 2
        );
      }, "restored room in popup"),
    );
    await check("redis-retained", !!store && frame.position >= 4.9);
    await check(
      "identity-reused",
      member.packets.some(
        (f) =>
          f.connection > 1 && f.type === "room:joined" && f.id === original,
      ) &&
        host.packets.some(
          (f) => f.connection > 1 && f.type === "room:joined" && f.id === owner,
        ),
    );
    await check(
      "error-cleared",
      await until(
        async () => (await p.clearError()) && (await p.view()).connected,
        "maintenance cleared",
      ),
    );
    await p.close();
    const action = await drive(l, "member", "Play", true, 1);
    await check("initiator-visible", action.end.member.time > 5);
    await check("peer-result", action.end.owner.time > 5);
  });
});

// Mandatory contrasting case. No coverage credit for a lost room.
export const memoryRestart = experiment("memory-restart", [], async (l) => {
  const { a } = await cluster(l, "memory");
  const p = await l.panel("member");
  await a.stop();
  await p.error(/maintenance|维护/);
  await node(l, "replacement", undefined, a.port);
  await until(
    () =>
      l.links.member.packets.some(
        (f) => f.type === "error" && f.code === "room_not_found",
      ),
    "lost room",
    20000,
  );
  await p.error(/room was not found|房间不存在/i);
  assert.ok(!(await p.view()).joined);
  await p.close();
});
const retryKey = "ownership.first-resync-publish-retry";
const reaperKey = "reaper.failed-first-announcement.retry-converge";
export const retries = [false, true].map((reap) => {
  const key = reap ? reaperKey : retryKey;
  return experiment(
    reap ? "reaper" : "resync",
    reap ? [key] : [key, "ownership.owner-reconnect"],
    async (l) => {
      const { a, b, original, owner } = await cluster(l, "pair");
      const { member, owner: host } = l.links;
      const p = await l.panel("member");
      const initiator = await l.panel("owner");
      const initial = member.packets.find(
        (f) =>
          !f.up &&
          f.type === "room:state" &&
          f.members === 2 &&
          f.sharer === owner,
      );
      assert.ok(initial?.name);
      await until(async () => {
        const view = await p.view();
        return (
          view.members.length === 2 &&
          view.video === video.bvid &&
          showsSharer(view, initial.name)
        );
      }, "initial sharer in survivor popup");
      const trigger = reap ? b : a;
      async function transition(
        expected: string,
        count: number,
        action: () => Promise<void>,
      ) {
        const index = member.packets.length;
        const document = await l.member.page.evaluate(
          () => performance.timeOrigin,
        );
        await trigger.arm();
        await action();
        const snapshot: Packet = await until(
          () =>
            member.packets
              .slice(index)
              .find(
                (f) =>
                  !f.up &&
                  f.type === "room:state" &&
                  f.members === count &&
                  f.sharer === expected,
              ),
          "idle ownership convergence",
          9000,
        );
        assert.equal(
          await l.member.page.evaluate(() => performance.timeOrigin),
          document,
        );
        assert.equal(snapshot.members, count);
        assert.deepEqual(trigger.attempts.slice(-2), [
          { attempt: 1, seats: count, primaryPurged: false },
          { attempt: 2, seats: count, primaryPurged: reap },
        ]);
        assert.ok(
          member.packets
            .slice(index)
            .every((f) => !f.up || f.type === "sync:ping"),
          "survivor must be idle",
        );
        const view = await until(async () => {
          const current = await p.view();
          return (
            current.members.length === count &&
            current.video === video.bvid &&
            showsSharer(current, snapshot.name) &&
            current
          );
        }, "owner in survivor popup");
        // Guest names can collide. The frame identifies the member, while
        // the popup must independently show that member's exact label.
        return { view, sharer: snapshot.sharer };
      }
      await l.ops.operation(key, async (check) => {
        host.offline = true;
        const remaining = await transition(original, 1, async () => {
          if (reap) await a.stop(true);
          else host.drop();
        });
        await check(
          "initiator-visible",
          await until(
            async () => !(await initiator.view()).connected,
            "originating browser disconnected",
          ),
        );
        if (!reap) {
          await l.ops.operation("ownership.owner-reconnect", async (proof) => {
            const back = await transition(owner, 2, async () => {
              host.offline = false;
            });
            assert.ok(
              host.packets.some(
                (f) => f.type === "room:joined" && f.id === owner,
              ),
            );
            await proof(
              "initiator-visible",
              await until(async () => {
                const current = await initiator.view();
                return (
                  current.connected &&
                  current.joined &&
                  current.members.length === 2 &&
                  current.owner === back.view.owner
                );
              }, "returning owner in popup"),
            );
            await proof(
              "peer-result",
              back.sharer !== remaining.sharer &&
                back.view.members.length === 2,
            );
          });
        }
        assert.equal(trigger.attempts.length, reap ? 2 : 4);
        await check(
          "peer-result",
          remaining.view.members.length === 1 &&
            remaining.sharer !== initial.sharer,
        );
        await check("idle-convergence", member.connections === 1);
      });
      await initiator.close();
      await p.close();
    },
  );
});
