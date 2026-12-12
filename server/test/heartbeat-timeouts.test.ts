import assert from "node:assert/strict";
import test from "node:test";
import {
  createHeartbeatTimeoutWindow,
  MAX_HEARTBEAT_TIMEOUTS,
} from "../src/admin/heartbeat-timeouts.js";
import { createMetricsCollector } from "../src/admin/metrics.js";
import { createInMemoryRuntimeStore } from "../src/runtime-store.js";

test("repeats become first occurrences as the rolling 15-minute window advances", () => {
  let now = 0;
  const window = createHeartbeatTimeoutWindow(() => now);
  window.record("a");
  now = 100;
  window.record("b");
  window.record("a");
  now = 899_999;
  assert.deepEqual(window.snapshot(), {
    members: 2,
    repeats: 1,
    truncated: false,
  });
  now++;
  assert.deepEqual(window.snapshot(), {
    members: 2,
    repeats: 0,
    truncated: false,
  });
  now += 100;
  assert.deepEqual(window.snapshot(), {
    members: 0,
    repeats: 0,
    truncated: false,
  });
});

test("even a single looping member is bounded, and truncation expires with the evicted events", () => {
  let now = 0;
  const window = createHeartbeatTimeoutWindow(() => now);
  window.record("oldest");
  now = 1;
  for (let i = 1; i < MAX_HEARTBEAT_TIMEOUTS; i++) {
    window.record("loop");
  }
  assert.deepEqual(window.snapshot(), {
    members: 2,
    repeats: MAX_HEARTBEAT_TIMEOUTS - 2,
    truncated: false,
  });
  window.record("loop");
  assert.deepEqual(window.snapshot(), {
    members: 1,
    repeats: MAX_HEARTBEAT_TIMEOUTS - 1,
    truncated: true,
  });
  now = 900_000;
  assert.deepEqual(window.snapshot(), {
    members: 1,
    repeats: MAX_HEARTBEAT_TIMEOUTS - 1,
    truncated: false,
  });
  now++;
  window.record("new");
  assert.deepEqual(window.snapshot(), {
    members: 1,
    repeats: 0,
    truncated: false,
  });
});

test("heartbeat metrics expose only fixed origins and exclude anonymous sockets from member counts", async () => {
  const metrics = createMetricsCollector({
    runtimeStore: createInMemoryRuntimeStore(() => 0),
    roomStore: { countRooms: async () => 0 },
  });
  assert.doesNotMatch(await metrics.render(), /bili_syncplay_ws_heartbeat_/);
  const record = metrics.declareWsHeartbeat();
  const initial = await metrics.render();
  assert.match(initial, /^bili_syncplay_ws_heartbeat_timeout_members_15m 0$/m);
  assert.match(initial, /^bili_syncplay_ws_heartbeat_timeout_repeats_15m 0$/m);
  assert.match(
    initial,
    /^bili_syncplay_ws_heartbeat_timeout_window_truncated 0$/m,
  );
  assert.match(
    initial,
    /^bili_syncplay_ws_heartbeat_timeout_connection_age_seconds_count 0$/m,
  );
  for (const origin of ["chrome", "edge", "firefox", "other"]) {
    assert.ok(
      initial.includes(
        `bili_syncplay_ws_heartbeat_timeouts_total{origin="${origin}"} 0\n`,
      ),
    );
  }

  record({
    memberId: "private-a",
    origin: "chrome-extension://lbmckljnginagfabglpfdepofoglfdkj",
    ageMs: 90_000,
  });
  record({
    memberId: "private-a",
    origin: "chrome-extension://cpgcalajpoihfgfeidmnijcdimnjniam",
    ageMs: 90_001,
  });
  record({
    memberId: "private-b",
    origin: "moz-extension://12345678-90ab-cdef-1234-567890abcdef",
    ageMs: 330_000,
  });
  record({
    memberId: "private-b",
    origin: "moz-extension://ffffffff-0000-1111-2222-333344445555",
    ageMs: 360_000,
  });
  record({
    memberId: "private-b",
    origin: "chrome-extension://unlisted",
    ageMs: 30_000,
  });
  record({ memberId: null, origin: null, ageMs: 660_000 });
  record({
    memberId: null,
    origin: "moz-extension://invalid",
    ageMs: 7_201_000,
  });

  const text = await metrics.render();
  assert.doesNotMatch(
    text,
    /private-|extension:|12345678|unlisted|333344445555/,
  );
  assert.match(text, /^bili_syncplay_ws_heartbeat_timeout_members_15m 2$/m);
  assert.match(text, /^bili_syncplay_ws_heartbeat_timeout_repeats_15m 3$/m);
  assert.deepEqual(
    text
      .split("\n")
      .filter((line) =>
        line.startsWith("bili_syncplay_ws_heartbeat_timeouts_total"),
      ),
    [
      'bili_syncplay_ws_heartbeat_timeouts_total{origin="chrome"} 1',
      'bili_syncplay_ws_heartbeat_timeouts_total{origin="edge"} 1',
      'bili_syncplay_ws_heartbeat_timeouts_total{origin="firefox"} 2',
      'bili_syncplay_ws_heartbeat_timeouts_total{origin="other"} 3',
    ],
  );
  const age = "bili_syncplay_ws_heartbeat_timeout_connection_age_seconds";
  assert.ok(text.includes(`${age}_bucket{le="90"} 2\n`));
  assert.ok(text.includes(`${age}_bucket{le="330"} 4\n`));
  assert.ok(text.includes(`${age}_bucket{le="360"} 5\n`));
  assert.ok(text.includes(`${age}_bucket{le="+Inf"} 7\n`));
  assert.ok(text.includes(`${age}_count 7\n`));
});
