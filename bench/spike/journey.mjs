import assert from "node:assert/strict";
import { clockProbe } from "./clock.mjs";
import { measure } from "./media.mjs";
import { routeMedia, openOwner, confirmMedia } from "./browser.mjs";
import { until } from "./runtime.mjs";

export async function journey({
  a,
  b,
  server,
  clip,
  initial,
  dist,
  audible,
  clock,
}) {
  await routeMedia(a.context, clip, true, server.url);
  await routeMedia(b.context, clip, !audible, server.url);
  const signals = await openOwner(a, dist);
  const p = await a.popup(initial);
  await p.configure(server.url);
  await p.close();
  const restart = await a.stop();
  const owner = await a.popup(server.url);
  const cold = await restart(owner.signals[0]);
  await owner.click("#create-room");
  await owner.check(
    "!document.querySelector('#room-panel-joined').hidden",
    "room created",
  );
  const code = await owner.read(
    "document.querySelector('#room-status').textContent",
  );
  await a.context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await owner.click("#copy-room");
  await owner.check(
    "document.querySelector('#copy-room').classList.contains('success-button')",
    "copy",
  );
  const invite = await owner.read("navigator.clipboard.readText()");
  assert.ok(invite.startsWith(code + ":") && invite.split(":").length === 2);
  const q = await b.popup(initial);
  assert.ok(
    await q.read("!document.querySelector('#room-panel-idle').hidden"),
    "profiles must not share storage",
  );
  await q.configure(server.url);
  await q.fill("#room-code", invite);
  await q.click("#join-room");
  await q.check("document.querySelectorAll('.member-chip').length===2", "join");
  const inspect = await server.inspect(code);
  const before = await inspect();
  assert.equal(before.members.length, 2);
  assert.ok(!before.room.sharedVideo);
  const handshake = ["/api/connection-check", "/", "upgrade"];
  assert.deepEqual(server.trace, [...handshake, ...handshake]);
  await q.close();
  const [received] = await Promise.all([
    b.context.waitForEvent("page"),
    owner.click("#share-current-video"),
  ]);
  b.page = received;
  await confirmMedia(received, !audible);
  const shared =
    "document.querySelector('#shared-video-meta').textContent==='BV1xx411c7mD'";
  await owner.check(shared, "owner share");
  const checkB = await b.popup(server.url);
  await checkB.check(shared, "member share");
  await checkB.close();
  const initialMembers = before.members.map((m) => m.memberId).sort();
  const after = await inspect();
  assert.ok(after.room.sharedVideo?.url === received.url(), "wrong shared URL");
  const sessions = before.members.map((m) => m.sessionId).sort();
  async function rejoined() {
    const detail = await inspect();
    return (
      detail.room.sharedVideo?.url === after.room.sharedVideo.url &&
      detail.members.length === 2 &&
      detail.members.filter((m) => sessions.includes(m.sessionId)).length ===
        1 &&
      JSON.stringify(detail.members.map((m) => m.memberId).sort()) ===
        JSON.stringify(initialMembers)
    );
  }
  await owner.close();
  const wake = await a.stop();
  const fresh = await a.popup(server.url);
  assert.notEqual(owner.documentId, fresh.documentId);
  const fromPopup = await wake(fresh.signals[0]);
  await fresh.check(
    shared +
      "&&document.querySelector('#server-status').classList.contains('is-connected')",
    "popup recovery",
  );
  await until(
    () => server.trace.filter((x) => x === "upgrade").length === 3,
    "new connection",
  );
  await until(rejoined, "restored both identities");
  sessions.splice(
    0,
    sessions.length,
    ...(await inspect()).members.map((m) => m.sessionId),
  );
  await fresh.close();
  const reload = await a.stop();
  signals.length = 0;
  await a.page.reload();
  await confirmMedia(a.page, true);
  await until(
    () => signals.some((x) => x.label === "hydrated"),
    "successful room hydration",
  );
  assert.deepEqual(
    signals.slice(0, 3).map((e) => e.label),
    [
      "content:get-page-share-button-settings",
      "content:get-announcement",
      "content:get-room-state",
    ],
  );
  const fromContent = await reload(signals[0]);
  await until(
    () => server.trace.filter((x) => x === "upgrade").length === 4,
    "content connection",
  );
  await until(rejoined, "restored both identities");
  assert.deepEqual(server.trace, Array(4).fill(handshake).flat());
  const result = clock
    ? await clockProbe(clock, a, b, server.url, inspect)
    : await measure(a, b, audible, server.url);
  assert.ok(await rejoined(), "membership changed after recovery");
  return {
    cold,
    fromPopup,
    fromContent,
    updates: await server.updates(),
    result,
  };
}
