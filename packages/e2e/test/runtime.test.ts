import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:net";
import { rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { WebSocket } from "ws";
import { buildExtension, validateBuild } from "../src/build.js";
import { createRun } from "../src/run.js";
import { prepareServer } from "../src/server.js";
import { Redis } from "ioredis";
import { checkIsolatedRedis, redisRuntime } from "../src/redis.js";
import { videos, markup } from "../src/site.js";
import { PopupPage } from "../src/browser.js";
import { PROTOCOL_VERSION } from "@bili-syncplay/protocol";

test("all route contracts are distinct and media is muted from first markup", () => {
  assert.equal(videos.length, 11);
  for (const property of ["kind", "url", "title", "bvid", "cid"] as const)
    assert.equal(new Set(videos.map((v) => v[property])).size, videos.length);
  for (const video of videos) {
    const html = markup(video, "AA==");
    assert.match(html, /<video muted /);
    assert.match(html, /el.muted=true/);
    assert.match(html, /mount\(el\);player\(\).replaceWith/);
    assert.doesNotMatch(
      markup(video, "AA==", { unmuted: true }),
      /<video muted /,
    );
  }
});
test("ordinary popup tabs cannot invoke active-tab actions", async () => {
  const popup = new PopupPage({ kind: "tab", close: async () => {} });
  await assert.rejects(popup.share(), /requires an action popup/);
  await assert.rejects(popup.openShared(), /requires an action popup/);
});
test("isolated builds never accept another run, browser target or incomplete files", async (t) => {
  const first = await createRun(),
    second = await createRun();
  for (const run of [first, second])
    t.after(async () => {
      await run.close();
      await rmdir(run.artifacts);
    });
  const [a, b] = await Promise.all([
    prepareServer(first),
    prepareServer(second),
  ]);
  const [left, right] = await Promise.all([
    buildExtension(first, "chrome", a.bootstrap),
    buildExtension(second, "chrome", b.bootstrap),
  ]);
  assert.notEqual(a.bootstrap, b.bootstrap);
  assert.notEqual(left.digest, right.digest);
  await validateBuild(first, left, "chrome", a.bootstrap);
  await validateBuild(second, right, "chrome", b.bootstrap);
  await assert.rejects(validateBuild(first, right, "chrome", b.bootstrap));
  await assert.rejects(validateBuild(first, left, "firefox", a.bootstrap));
  await assert.rejects(
    validateBuild(
      first,
      { ...left, dir: "extension/dist" },
      "chrome",
      a.bootstrap,
    ),
  );
  await unlink(join(left.dir, "popup.js"));
  await assert.rejects(
    validateBuild(first, left, "chrome", a.bootstrap),
    /Missing extension/,
  );
});
async function rebind(url: string) {
  const socket = createServer();
  socket.listen(Number(new URL(url).port), "127.0.0.1");
  await once(socket, "listening");
  await new Promise<void>((resolve, reject) =>
    socket.close((e) => (e ? reject(e) : resolve())),
  );
}
test("the sink can close independently while the WS service stays available", async (t) => {
  const run = await createRun();
  t.after(async () => {
    await run.close();
    await rmdir(run.artifacts);
  });
  const server = await prepareServer(run);
  await assert.rejects(server.start([]));
  const origin = "chrome-extension://" + "a".repeat(32);
  const backend = await server.start([origin]);
  await server.closeBootstrapSink();
  await server.closeBootstrapSink();
  await rebind(server.bootstrap);
  const socket = new WebSocket(backend.url, { origin });
  await once(socket, "open");
  const ack = once(socket, "message");
  socket.send(
    JSON.stringify({
      type: "room:create",
      payload: { displayName: "A", protocolVersion: PROTOCOL_VERSION },
    }),
  );
  assert.equal(JSON.parse(String((await ack)[0])).type, "room:created");
  socket.close();
  await once(socket, "close");
  await server.close();
  await server.close();
  await rebind(backend.url);
  await assert.rejects(server.start([origin]));
});
test("unavailable external Redis fails and does not become managed", async (t) => {
  const run = await createRun();
  t.after(async () => {
    await run.close();
    await rmdir(run.artifacts);
  });
  const closed = createServer((socket) => socket.destroy());
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  t.after(() => {
    closed.close();
  });
  const address = closed.address();
  assert.ok(address && typeof address === "object");
  const url = "redis://127.0.0.1:" + address.port;
  await assert.rejects(redisRuntime(run, url), /health check/);
  await assert.rejects(checkIsolatedRedis(url), /health check/);
});

test("the CI Redis check scans every page for leftover keys without deleting them", async (t) => {
  const url = "redis://127.0.0.1:6379";
  t.mock.method(Redis.prototype, "connect", async () => {});
  const disconnect = t.mock.method(Redis.prototype, "disconnect", () => {});
  t.mock.method(Redis.prototype, "ping", async () => "PONG");
  const unlink = t.mock.method(Redis.prototype, "unlink", async () => 1);
  let residue = false;
  const scan = t.mock.method(
    Redis.prototype,
    "scan",
    async (cursor: string, match: string, pattern: string) => {
      assert.equal(match, "MATCH");
      assert.equal(pattern, "bsp:e2e:*");
      if (cursor === "0") return ["12", []];
      assert.equal(cursor, "12");
      return ["0", residue ? ["bsp:e2e:forgotten:key"] : []];
    },
  );
  await checkIsolatedRedis(url);
  residue = true;
  await assert.rejects(checkIsolatedRedis(url), /namespace cleanup/);
  assert.equal(scan.mock.callCount(), 4);
  assert.equal(unlink.mock.callCount(), 0);
  assert.equal(disconnect.mock.callCount(), 2);
});
