import test from "node:test";
import assert from "node:assert/strict";
import { assertLateResponse } from "../src/admin-race.js";
import { collectAdminEvents } from "../src/admin-server.js";
import { catalog } from "../src/catalog.js";
import { verifyAdminScope } from "../src/operations.js";
import {
  fillSecret,
  redactSecretText,
  sanitizeSecretError,
  spaced,
  waitForModalReady,
} from "../src/admin-page.js";
import { startedRequests, type AdminRequest } from "../src/admin-browser.js";
import {
  expectedRoomOrder,
  isAuditLogListResult,
  isEventListResult,
  isRoomDetail,
  isRoomListResult,
} from "../src/admin-fixtures.js";

test("a visible admin dialog is not ready during motion preparation or animation", async () => {
  const states = [
    "ant-modal ant-zoom-appear ant-zoom-appear-prepare ant-zoom",
    "ant-modal ant-zoom-appear ant-zoom-appear-active ant-zoom",
    "ant-modal",
  ];
  let visible = false;
  await waitForModalReady({
    async waitFor(options) {
      assert.equal(options?.state, "visible");
      visible = true;
    },
    async getAttribute(name) {
      assert.ok(visible);
      assert.equal(name, "class");
      assert.ok(states.length, "the stationary dialog is ready immediately");
      return states.shift() ?? null;
    },
  });
  assert.equal(states.length, 0);
});

const adminIds = ["040", "041", "042", "043", "044", "045"].map(
  (id) => "REQ-F" + id,
);

test("the admin matrix requires all 147 M4 operation keys", () => {
  const required = catalog
    .filter((operation) => adminIds.includes(operation.requirementId))
    .map((operation) => operation.operationKey);
  assert.equal(required.length, 147);
  assert.equal(
    required.filter((key) => key.startsWith("admin.auth.")).length,
    5,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.navigation.")).length,
    6,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.page.")).length,
    63,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.governance.")).length,
    31,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.client-observe.")).length,
    9,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.authorization.")).length,
    6,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.announcement.")).length,
    19,
  );
  assert.equal(
    required.filter(
      (key) =>
        key.startsWith("announcement.observe.") ||
        key.startsWith("announcement.dismiss."),
    ).length,
    8,
  );
  assert.equal(verifyAdminScope(required), 147);
  for (const key of required)
    assert.throws(
      () => verifyAdminScope(required.filter((other) => other !== key)),
      /missing or unexpected admin operations/,
    );
  assert.throws(() => verifyAdminScope([...required, "room.create"]));
});

test("Ant Design's spaced two-character button labels still match", () => {
  assert.ok(spaced("登录").test("登 录"));
  assert.ok(spaced("登录").test("登录"));
  assert.ok(!spaced("登录").test("注册"));
  assert.ok(spaced("重试").test("重 试"));
});

test("sensitive input failures never expose the typed value", async () => {
  const secret = "pw-Secret-123!";
  const leaked = new Error(
    'locator.fill: Timeout 10000ms exceeded. waiting for fill("' +
      secret +
      '")',
  );
  leaked.stack = "Error: " + leaked.message + "\n    at fill";
  const sanitized = sanitizeSecretError(leaked, [secret]);
  assert.ok(!sanitized.message.includes(secret));
  assert.ok(!String(sanitized.stack).includes(secret));
  assert.ok(!String(sanitized.stack).includes(encodeURIComponent(secret)));
  assert.equal(sanitized.cause, undefined);
  assert.match(sanitized.message, /\[redacted\]/);
  assert.equal(
    redactSecretText("x=" + encodeURIComponent(secret), [secret]),
    "x=[redacted]",
  );

  let captured: unknown;
  try {
    await fillSecret(
      {
        fill: async () => {
          throw leaked;
        },
      },
      secret,
    );
  } catch (error) {
    captured = error;
  }
  assert.ok(captured instanceof Error);
  assert.ok(!captured.message.includes(secret));
  assert.ok(!String(captured.stack).includes(secret));
  assert.equal(captured.cause, undefined);
});

test("absence checks count started requests even while they are still in flight", () => {
  const inFlight: AdminRequest = {
    seq: 0,
    method: "POST",
    path: "/api/admin/rooms/ROOM1/close",
    search: {},
    resourceType: "fetch",
    at: 1,
    bearer: "same",
  };
  const settled: AdminRequest = {
    ...inFlight,
    seq: 1,
    at: 2,
    status: 200,
    settledAt: 3,
  };
  const records = [inFlight, settled];
  const governance = (request: AdminRequest) =>
    request.method === "POST" && request.path.startsWith("/api/admin/rooms/");
  assert.equal(startedRequests(records, 0, governance).length, 2);
  assert.equal(
    records.filter(
      (request) =>
        request.status !== undefined || request.failure !== undefined,
    ).length,
    1,
  );
  assert.equal(startedRequests(records, 1, governance).length, 1);
});

test("expected room order is derived from fixture metadata, not the API", () => {
  const rooms = [
    {
      code: "A",
      createdAt: 1,
      lastActiveAt: 10,
      memberCount: 2,
      expired: false,
    },
    {
      code: "B",
      createdAt: 2,
      lastActiveAt: 30,
      memberCount: 1,
      expired: false,
    },
    {
      code: "C",
      createdAt: 3,
      lastActiveAt: 20,
      memberCount: 3,
      expired: false,
    },
    {
      code: "D",
      createdAt: 4,
      lastActiveAt: 40,
      memberCount: 1,
      expired: false,
    },
    { code: "E", createdAt: 0, lastActiveAt: 0, memberCount: 0, expired: true },
  ];
  assert.deepEqual(
    expectedRoomOrder(rooms, { sortBy: "createdAt", sortOrder: "asc" }),
    ["A", "B", "C", "D"],
  );
  assert.deepEqual(
    expectedRoomOrder(rooms, { sortBy: "createdAt", sortOrder: "desc" }),
    ["D", "C", "B", "A"],
  );
  assert.deepEqual(
    expectedRoomOrder(rooms, { sortBy: "lastActiveAt", sortOrder: "asc" }),
    ["A", "C", "B", "D"],
  );
  assert.deepEqual(
    expectedRoomOrder(rooms, { sortBy: "lastActiveAt", sortOrder: "desc" }),
    ["D", "B", "C", "A"],
  );
  // Stable member-count sort over the requested last-active ordering.
  assert.deepEqual(
    expectedRoomOrder(rooms, { sortBy: "memberCount", sortOrder: "asc" }),
    ["B", "D", "A", "C"],
  );
  assert.deepEqual(
    expectedRoomOrder(rooms, { sortBy: "memberCount", sortOrder: "desc" }),
    ["C", "A", "D", "B"],
  );
  assert.notDeepEqual(
    expectedRoomOrder(rooms, { sortBy: "memberCount", sortOrder: "asc" }),
    expectedRoomOrder(rooms, { sortBy: "createdAt", sortOrder: "asc" }),
  );
  assert.deepEqual(
    expectedRoomOrder(rooms, {
      sortBy: "createdAt",
      sortOrder: "asc",
      includeExpired: true,
    }),
    ["E", "A", "B", "C", "D"],
  );
  assert.deepEqual(
    expectedRoomOrder(rooms, {
      sortBy: "createdAt",
      sortOrder: "asc",
      includeExpired: true,
      page: 2,
      pageSize: 2,
    }),
    ["B", "C"],
  );
});

test("admin fixture responses are validated at runtime instead of cast", () => {
  const room = {
    roomCode: "ABC123",
    createdAt: 1,
    lastActiveAt: 2,
    memberCount: 1,
    isActive: true,
    expiresAt: null,
    ownerDisplayName: "Owner",
    ownerMemberId: "m1",
    instanceIds: ["node-1"],
    sharedVideo: null,
    playback: null,
  };
  assert.ok(
    isRoomListResult({
      items: [room],
      pagination: { page: 1, pageSize: 20, total: 1 },
    }),
  );
  assert.ok(
    !isRoomListResult({
      items: [{ ...room, roomCode: 123 }],
      pagination: { page: 1, pageSize: 20, total: 1 },
    }),
  );
  assert.ok(!isRoomListResult({ items: [room] }));
  const detail = {
    room,
    members: [
      {
        sessionId: "s1",
        memberId: "m1",
        displayName: "Owner",
        joinedAt: 1,
        remoteAddress: null,
        origin: null,
      },
    ],
    recentEvents: [],
  };
  assert.ok(isRoomDetail(detail));
  const video = {
    videoId: "BV1govclient",
    title: "Shared",
    url: "https://www.bilibili.com/video/BV1govclient",
    sharedByMemberId: "5b258ea2-da76-4a7b-9cec-5306974240b5",
  };
  assert.ok(isRoomDetail({ ...detail, room: { ...room, sharedVideo: video } }));
  assert.ok(
    !isRoomDetail({
      ...detail,
      room: { ...room, sharedVideo: { ...video, sharedByMemberId: 42 } },
    }),
  );
  for (const patch of [
    { instanceIds: undefined },
    { instanceIds: [null] },
    { playback: {} },
    { sharedVideo: {} },
  ]) {
    assert.ok(!isRoomDetail({ ...detail, room: { ...room, ...patch } }));
  }
  for (const field of ["joinedAt", "remoteAddress", "origin"]) {
    assert.ok(
      !isRoomDetail({
        ...detail,
        members: [{ ...detail.members[0], [field]: undefined }],
      }),
    );
  }
  assert.ok(!isRoomDetail({ ...detail, recentEvents: [null] }));
  assert.ok(!isRoomDetail({ ...detail, members: [{ sessionId: "s1" }] }));
  const event = {
    id: "e1",
    timestamp: "2026-01-01T00:00:00.000Z",
    event: "room_created",
    roomCode: null,
    sessionId: null,
    remoteAddress: null,
    origin: null,
    result: "ok",
    details: {},
  };
  const pagination = { page: 1, pageSize: 20 };
  assert.ok(isRoomDetail({ ...detail, recentEvents: [event] }));
  assert.ok(isEventListResult({ items: [event], total: 1, pagination }));
  assert.ok(!isEventListResult({ items: [event], total: 1 }));
  assert.ok(
    !isEventListResult({
      items: [{ ...event, timestamp: undefined }],
      total: 1,
      pagination,
    }),
  );
  assert.ok(
    !isEventListResult({
      items: [{ ...event, details: "bad" }],
      total: 1,
      pagination,
    }),
  );
  const audit = {
    id: "a1",
    timestamp: "2026-01-01T00:00:00.000Z",
    actor: { adminId: "admin-1", username: "ops", role: "admin" },
    action: "close_room",
    targetType: "room",
    targetId: "A",
    request: { reason: "test" },
    result: "ok",
  };
  assert.ok(isAuditLogListResult({ items: [audit], total: 1, pagination }));
  assert.ok(!isAuditLogListResult({ items: [audit], total: 1 }));
  for (const patch of [
    { actor: { ...audit.actor, role: "invalid" } },
    { result: "bad" },
    { targetType: "other" },
    { commandStatus: "other" },
    { commandConfirmation: false },
  ]) {
    assert.ok(
      !isAuditLogListResult({
        items: [{ ...audit, ...patch }],
        total: 1,
        pagination,
      }),
    );
  }
  assert.ok(
    !isAuditLogListResult({
      items: [{ ...audit, actor: {} }],
      total: 1,
      pagination,
    }),
  );
});

test("a new response cannot stand in for the held announcement GET", () => {
  const stale: AdminRequest = {
    seq: 10,
    method: "GET",
    path: "/api/admin/announcement",
    search: {},
    resourceType: "fetch",
    at: 1,
    bearer: "same",
    status: 200,
    settledAt: 7,
  };
  const current: AdminRequest = {
    ...stale,
    seq: 11,
    method: "POST",
    at: 3,
    settledAt: 4,
  };
  assertLateResponse(stale, current, 5);
  assert.throws(() => assertLateResponse(current, current, 5));
  for (const patch of [
    { settledAt: undefined },
    { settledAt: 2 },
    { failure: "aborted" },
    { status: 503 },
    { seq: 12 },
  ])
    assert.throws(() => assertLateResponse({ ...stale, ...patch }, current, 5));
  assert.throws(() =>
    assertLateResponse(stale, { ...current, settledAt: 6 }, 5),
  );
});
test("empty, partial and failed event collection are distinct and sanitized", async () => {
  const pagination = { page: 1, pageSize: 100 };
  const empty = await collectAdminEvents(async () => ({
    items: [],
    total: 0,
    pagination,
  }));
  assert.equal(empty.collection.status, "complete");
  const invalid = await collectAdminEvents(async () => ({
    items: [],
    total: 0,
  }));
  assert.equal(invalid.collection.status, "failed");
  const denied = await collectAdminEvents(async () => {
    throw Error("private transport details");
  });
  assert.equal(denied.collection.status, "failed");
  const entry = {
    id: "e1",
    timestamp: "2026-01-01T00:00:00Z",
    event: "room_created",
    roomCode: null,
    sessionId: null,
    remoteAddress: null,
    origin: null,
    result: "ok",
    details: { message: "private payload" },
  };
  const partial = await collectAdminEvents(async (page) => {
    if (page === 2) throw Error("private transport details");
    return { items: [entry], total: 2, pagination };
  });
  assert.equal(partial.collection.status, "partial");
  assert.equal(partial.collection.page, 2);
  assert.equal(partial.events.length, 1);
  assert.ok(!JSON.stringify([partial, denied]).includes("private"));
});
