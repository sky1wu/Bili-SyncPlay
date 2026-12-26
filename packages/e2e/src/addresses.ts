import { until } from "../../../bench/spike/runtime.mjs";
import { getDefaultSecurityConfig } from "../../../server/src/app.js";
import { connectSeed, type SeedClient } from "./seed.js";
import { scenario } from "./session.js";

export const defaults = scenario(
  "default-address",
  ["popup.server-url.adjust-default"],
  async (s) => {
    const p = await s.configure(s.owner);
    await p.advanced(true);
    await s.ops.operation("popup.server-url.adjust-default", async (check) => {
      const value = s.server.bootstrap;
      await check("input", (await p.save("   ")) === "   ");
      await check("feedback", await p.adjusted(value));
      await check(
        "refill",
        (await p.addressValue()) === value && (await p.saved(value)),
      );
      await p.beginCreate();
      await p.error(/无法连接|unable to connect/i);
      await check("initiator-visible", !(await p.view()).connected);
      await check(
        "server-result",
        s.server.unexpectedRequests > 0 && !s.service.trace.length,
      );
    });
    await p.close();
  },
);

export const addresses = scenario(
  "addresses",
  [
    "popup.advanced-info.open",
    "popup.advanced-info.close",
    "popup.server-url.reject-invalid",
    "popup.server-url.save-ws",
    "popup.server-url.save-wss",
    "popup.server-url.reconnect-after-change",
    "room.create",
    "room.copy-invite",
    "room.join-enter",
    "room.leave",
  ],
  async (s) => {
    const { owner, member, service, server, ops, visible, output } = s;
    const p = await owner.open(server.bootstrap);
    await visible("popup.advanced-info.open", async () => {
      await p.advanced(true);
      return await p.setting();
    });
    await visible("popup.server-url.reject-invalid", async () => {
      await p.save("invalid");
      await p.error(/ws:.*wss:/);
      return !(await p.saved("invalid")) && !service.trace.length;
    });
    await p.advanced(false);
    await ops.operation("popup.server-url.save-ws", async (check) => {
      await p.configure(service.wsUrl);
      await check("initiator-visible", await p.saved(service.wsUrl));
      await ops.operation("room.create", async (create) => {
        await p.create();
        await create("initiator-visible", await p.confirmJoined());
        await create(
          "server-result",
          await until(() => server.events.includes("room_created"), "create"),
        );
      });
      await check(
        "server-result",
        service.matchesHandshakes({ url: service.wsUrl }),
      );
    });
    const inspect = await service.inspect(await p.code());
    const original = (await inspect()).members[0];
    const previous = { url: service.wsUrl, closed: true };
    const current = { url: service.url };
    await owner.context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const invite = await ops.operation("room.copy-invite", async (check) => {
      const text = await p.copyInvite();
      output.register(text);
      output.register(text.split(":")[1]);
      await check("initiator-visible", text.startsWith((await p.code()) + ":"));
      return text;
    });
    await p.advanced(true);
    await ops.operation("popup.advanced-info.close", async (check) => {
      await check("summary-click", await p.advanced(false));
      await check("hidden", await p.advancedHidden());
      await check("initiator-visible", await p.confirmJoined());
    });
    await ops.operation(
      "popup.server-url.reconnect-after-change",
      async (check) => {
        await p.configure(service.url);
        await check(
          "server-result",
          await until(async () => {
            const d = await inspect();
            return (
              d.members.length === 1 &&
              d.members[0].memberId === original.memberId &&
              d.members[0].sessionId !== original.sessionId &&
              service.matchesHandshakes(previous, current)
            );
          }, "reconnected on new endpoint"),
        );
        await check(
          "initiator-visible",
          (await p.saved(service.url)) && (await p.view()).connected,
        );
      },
    );
    await p.close();
    const q = await member.open(server.bootstrap);
    await ops.operation("popup.server-url.save-wss", async (check) => {
      await q.configure(service.url);
      await check("initiator-visible", await q.saved(service.url));
      await ops.operation("room.join-enter", async (join) => {
        await q.joinEnter(invite);
        await join(
          "initiator-visible",
          await until(
            async () => (await q.view()).members.length === 2,
            "Enter join",
          ),
        );
        await join("server-result", (await inspect()).members.length === 2);
      });
      await check(
        "server-result",
        service.matchesHandshakes(previous, current, current),
      );
    });
    await q.close();
    await ops.operation("room.leave", async (check) => {
      const ownerPanel = await owner.open(service.url);
      await ownerPanel.leave();
      await check("initiator-visible", !(await ownerPanel.view()).joined);
      await check(
        "server-result",
        await until(
          async () => (await inspect()).members.length === 1,
          "explicit leave",
        ),
      );
      await ownerPanel.close();
    });
  },
);

export const failures = scenario(
  "failures",
  ["REQ-F017", "popup.server-url.adjust-trim", "room.join-button"],
  async (s) => {
    const { owner, member, server, service, visible, ops } = s;
    const a = await s.configure(owner);
    await a.create();
    const code = await a.code();
    const inspect = await service.inspect(code);
    await owner.context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const invite = await a.copyInvite();
    s.output.register(invite);
    s.output.register(invite.split(":")[1]);
    await a.close();
    let p = await member.open(server.bootstrap);
    await visible("popup.failure.invalid-invite", async () => {
      await p.join("invalid");
      await p.error(/邀请格式无效|invalid.*invite/i);
      return !(await p.view()).joined;
    });
    await ops.operation("popup.server-url.adjust-trim", async (check) => {
      await p.advanced(true);
      const dirty = "  " + service.url + "  ";
      await check("input", (await p.save(dirty)) === dirty);
      await check("feedback", await p.adjusted(service.url));
      await check(
        "refill",
        (await p.addressValue()) === service.url &&
          (await p.saved(service.url)),
      );
      await p.advanced(false);
      await check("initiator-visible", !(await p.view()).connected);
      let unblock!: () => void;
      const pending = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      let blocked = false;
      const preflight =
        service.url.replace("wss:", "https:") + "/api/connection-check";
      await member.context.route(
        preflight,
        async (route) => {
          blocked = true;
          await pending;
          await route.continue();
        },
        { times: 1 },
      );
      try {
        await visible("popup.failure.connecting-disabled", async () => {
          await p.join(code + ":localinvalidtoken0");
          await until(() => blocked, "preflight stalled");
          return (await p.pending()) && !(await p.view()).connected;
        });
      } finally {
        unblock();
      }
      await ops.operation("popup.failure.server-rejected", async (reject) => {
        await p.error(/join token is invalid|加入码无效/i);
        await reject(
          "initiator-visible",
          !(await p.view()).joined && !(await p.pending()),
        );
        await reject(
          "server-result",
          server.events.includes("auth_failed") &&
            (await inspect()).members.length === 1,
        );
      });
      await check(
        "server-result",
        service.matchesHandshakes({ url: service.url }, { url: service.url }),
      );
    });
    await ops.operation("popup.failure.server-rejected", async (reject) => {
      // A full room used to leave the background join pending even after
      // the popup was closed. Retry through the reopened popup below.
      const seats: SeedClient[] = [];
      const capacity = getDefaultSecurityConfig().maxMembersPerRoom;
      try {
        for (let i = 1; i < capacity; i++) {
          const seat = await connectSeed(service.wsUrl, owner.origin);
          seats.push(seat);
          await seat.join(code, invite.split(":")[1], "Seat" + i);
        }
        await p.join(invite);
        await p.error(/room is full|房间已满/i);
        await p.close();
        p = await member.open(service.url);
        await p.error(/room is full|房间已满/i);
        await reject(
          "initiator-visible",
          !(await p.view()).joined && !(await p.pending()),
        );
        await reject(
          "server-result",
          (await inspect()).members.length === capacity,
        );
      } finally {
        for (const seat of seats) seat.close();
      }
      await until(
        async () => (await inspect()).members.length === 1,
        "seats released",
      );
    });
    await ops.operation("room.join-button", async (check) => {
      const resume = service.holdLastClient();
      try {
        await visible("popup.failure.room-pending-disabled", async () => {
          await p.join(invite);
          return (await p.pending()) && (await p.view()).connected;
        });
      } finally {
        resume();
      }
      await check(
        "initiator-visible",
        await until(
          async () => (await p.view()).members.length === 2,
          "join button",
        ),
      );
      await check("server-result", (await inspect()).members.length === 2);
    });
    await p.close();
  },
);
