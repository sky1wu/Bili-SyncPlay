import { isRoomState } from "@bili-syncplay/protocol";
import { until } from "../../../bench/spike/runtime.mjs";
import type {
  AuditLogListResult,
  EventListResult,
  RoomDetail,
  RoomListResult,
  RoomSummary,
  RuntimeEventRecord,
} from "../../admin-ui/src/api/types.js";
import type { prepareAdminServer } from "./admin-server.js";
import { connectSeed, type SeedClient, type SeedIdentity } from "./seed.js";

export type AdminService = Awaited<ReturnType<typeof prepareAdminServer>>;
export type Clock = { now: number };

/** Raised limits only for fixture population; product paths stay real. */
export const SEED_SERVER_OPTIONS = {
  maxConnectionsPerIp: 300,
  connectionAttemptsPerMinute: 3000,
  rateLimits: {
    roomCreatePerMinute: 2000,
    roomJoinPerMinute: 2000,
    videoSharePer10Seconds: 2000,
    playbackUpdatePerSecond: 500,
    playbackUpdateBurst: 500,
    syncRequestPer10Seconds: 2000,
    syncPingPerSecond: 2000,
    syncPingBurst: 2000,
  },
  roomCleanupIntervalMs: 3_600_000,
} as const;

export type SeededRoom = {
  index: number;
  code: string;
  displayName: string;
  owner: SeedIdentity;
  ownerClient: SeedClient;
  clients: SeedClient[];
  memberCount: number;
  createdAt: number;
  lastActiveAt: number;
  expired: boolean;
};

export type SeededRooms = {
  token: string;
  rooms: SeededRoom[];
  expired: SeededRoom;
  active: SeededRoom[];
  idle: SeededRoom[];
  clock: Clock;
  close(): void;
};

type UnknownRecord = Record<string, unknown>;
function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}
const optionalString = (value: unknown) =>
  value === undefined || typeof value === "string";
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function hasPagination(value: unknown): value is UnknownRecord {
  return (
    isRecord(value) &&
    count(value.page) &&
    value.page > 0 &&
    count(value.pageSize) &&
    value.pageSize > 0
  );
}
function isEvent(value: unknown): value is RuntimeEventRecord {
  return (
    isRecord(value) &&
    optionalString(value.instanceId) &&
    typeof value.id === "string" &&
    typeof value.timestamp === "string" &&
    typeof value.event === "string" &&
    isNullableString(value.roomCode) &&
    isNullableString(value.sessionId) &&
    isNullableString(value.remoteAddress) &&
    isNullableString(value.origin) &&
    isNullableString(value.result) &&
    isRecord(value.details)
  );
}
export function isRoomSummary(value: unknown): value is RoomSummary {
  return (
    isRecord(value) &&
    optionalString(value.instanceId) &&
    Array.isArray(value.instanceIds) &&
    value.instanceIds.every((id) => typeof id === "string") &&
    Number.isFinite(value.createdAt) &&
    Number.isFinite(value.lastActiveAt) &&
    count(value.memberCount) &&
    typeof value.isActive === "boolean" &&
    (value.expiresAt === null || Number.isFinite(value.expiresAt)) &&
    isNullableString(value.ownerDisplayName) &&
    (value.ownerMemberId === null || typeof value.ownerMemberId === "string") &&
    // The server can assign a 36-character UUID to the sharer. The client
    // submission guard has a tighter limit. Admin members are checked separately.
    isRoomState({
      roomCode: value.roomCode,
      sharedVideo: value.sharedVideo,
      playback: value.playback,
      members: [],
    })
  );
}
export function isRoomListResult(value: unknown): value is RoomListResult {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(isRoomSummary) &&
    hasPagination(value.pagination) &&
    count(value.pagination.total)
  );
}
export function isRoomDetail(value: unknown): value is RoomDetail {
  return (
    isRecord(value) &&
    optionalString(value.instanceId) &&
    isRoomSummary(value.room) &&
    Array.isArray(value.members) &&
    value.members.every(
      (member) =>
        isRecord(member) &&
        typeof member.sessionId === "string" &&
        typeof member.memberId === "string" &&
        typeof member.displayName === "string" &&
        optionalString(member.instanceId) &&
        Number.isFinite(member.joinedAt) &&
        isNullableString(member.remoteAddress) &&
        isNullableString(member.origin),
    ) &&
    Array.isArray(value.recentEvents) &&
    value.recentEvents.every(isEvent)
  );
}
export function isEventListResult(value: unknown): value is EventListResult {
  return (
    isRecord(value) &&
    hasPagination(value.pagination) &&
    count(value.total) &&
    Array.isArray(value.items) &&
    value.items.every(isEvent)
  );
}
export function isAuditLogListResult(
  value: unknown,
): value is AuditLogListResult {
  return (
    isRecord(value) &&
    hasPagination(value.pagination) &&
    count(value.total) &&
    Array.isArray(value.items) &&
    value.items.every(
      (item) =>
        isRecord(item) &&
        typeof item.id === "string" &&
        typeof item.action === "string" &&
        ["room", "session", "member", "config", "block", "announcement"].some(
          (t) => t === item.targetType,
        ) &&
        typeof item.targetId === "string" &&
        typeof item.timestamp === "string" &&
        ["ok", "rejected", "error"].some((t) => t === item.result) &&
        isRecord(item.actor) &&
        typeof item.actor.adminId === "string" &&
        typeof item.actor.username === "string" &&
        (item.actor.role === "viewer" ||
          item.actor.role === "operator" ||
          item.actor.role === "admin") &&
        [
          item.instanceId,
          item.targetInstanceId,
          item.executorInstanceId,
          item.commandRequestId,
          item.commandCode,
        ].every(optionalString) &&
        (item.commandStatus === undefined ||
          ["ok", "not_found", "stale_target", "error"].some(
            (t) => t === item.commandStatus,
          )) &&
        (item.commandConfirmation === undefined ||
          item.commandConfirmation === "unconfirmed") &&
        isRecord(item.request) &&
        (item.reason === undefined || typeof item.reason === "string"),
    )
  );
}
function fixtureData<T>(
  value: unknown,
  guard: (value: unknown) => value is T,
  label: string,
): T {
  if (!guard(value)) throw Error("Invalid " + label + " fixture response");
  return value;
}

function querySuffix(query: Record<string, string | number | boolean>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    params.set(key, String(value));
  return params.size ? "?" + params.toString() : "";
}

export async function listRooms(
  service: AdminService,
  token: string,
  query: Record<string, string | number | boolean> = {},
): Promise<RoomListResult> {
  const result = await service.api(token, "rooms" + querySuffix(query));
  if (result.status !== 200) throw Error("Room list fixture failed");
  return fixtureData(result.data, isRoomListResult, "room list");
}

export async function roomDetail(
  service: AdminService,
  token: string,
  code: string,
): Promise<{ status: number; detail: RoomDetail | undefined }> {
  const result = await service.api(token, "rooms/" + encodeURIComponent(code));
  return {
    status: result.status,
    detail:
      result.status === 200
        ? fixtureData(result.data, isRoomDetail, "room detail")
        : undefined,
  };
}

export async function eventList(
  service: AdminService,
  token: string,
  query: Record<string, string | number | boolean> = {},
): Promise<EventListResult> {
  const result = await service.api(token, "events" + querySuffix(query));
  if (result.status !== 200) throw Error("Event list fixture failed");
  return fixtureData(result.data, isEventListResult, "event list");
}

export async function auditList(
  service: AdminService,
  token: string,
  query: Record<string, string | number | boolean> = {},
): Promise<AuditLogListResult> {
  const result = await service.api(token, "audit-logs" + querySuffix(query));
  if (result.status !== 200) throw Error("Audit list fixture failed");
  return fixtureData(result.data, isAuditLogListResult, "audit list");
}

const MEMBER_COUNTS = [
  1, 0, 3, 2, 0, 4, 1, 2, 0, 3, 1, 0, 2, 4, 1, 0, 3, 2, 1, 0, 4, 2, 3,
];
const BUMP_ORDER = [2, 6, 10, 14, 18, 22];

/**
 * Computes expected room order from independent fixture metadata only. It
 * never calls the admin API under test. Member-count sorting mirrors the
 * documented stable sort over the requested last-active ordering, so ties in
 * member count remain deterministic.
 */
export function expectedRoomOrder(
  rooms: ReadonlyArray<
    Pick<
      SeededRoom,
      "code" | "memberCount" | "createdAt" | "lastActiveAt" | "expired"
    >
  >,
  options: {
    sortBy: "createdAt" | "lastActiveAt" | "memberCount";
    sortOrder: "asc" | "desc";
    page?: number;
    pageSize?: number;
    includeExpired?: boolean;
  },
) {
  const factor = options.sortOrder === "asc" ? 1 : -1;
  const ordered = rooms.filter(
    (room) => !room.expired || options.includeExpired === true,
  );
  if (options.sortBy === "memberCount") {
    ordered.sort(
      (left, right) => (left.lastActiveAt - right.lastActiveAt) * factor,
    );
    ordered.sort(
      (left, right) => (left.memberCount - right.memberCount) * factor,
    );
  } else {
    const field = options.sortBy;
    ordered.sort((left, right) => (left[field] - right[field]) * factor);
  }
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? 20;
  return ordered
    .slice((page - 1) * pageSize, page * pageSize)
    .map((room) => room.code);
}

/**
 * Populates rooms through the real WebSocket protocol. Created-at order is
 * creation order, last-active order moves bumped older rooms to the end, and
 * member counts follow a third permutation so all six sorts are distinct.
 */
export async function seedRooms(
  service: AdminService,
  clock: Clock,
  start: number,
): Promise<SeededRooms> {
  let token = await service.apiLogin();
  const clients: SeedClient[] = [];
  const rooms: SeededRoom[] = [];
  const allClients = () => {
    for (const client of clients) client.close();
  };
  // One room is allowed to become empty and then expires when the clock
  // advances to the creation window of the remaining rooms.
  clock.now = start - 30 * 60_000;
  const expiredClient = await connectSeed(service.wsUrl);
  clients.push(expiredClient);
  const expiredIdentity = await expiredClient.create("ExpiredOwner");
  expiredClient.leave(expiredIdentity.memberToken);
  await until(async () => {
    const { detail } = await roomDetail(
      service,
      token,
      expiredIdentity.roomCode,
    );
    return (
      detail !== undefined &&
      detail.members.length === 0 &&
      detail.room.expiresAt !== null &&
      detail.room.expiresAt <= start
    );
  }, "expired seed room becomes empty");
  expiredClient.close();
  const expiredAt = start - 30 * 60_000;
  const expired: SeededRoom = {
    index: -1,
    code: expiredIdentity.roomCode,
    displayName: "ExpiredOwner",
    owner: expiredIdentity,
    ownerClient: expiredClient,
    clients: [expiredClient],
    memberCount: 0,
    createdAt: expiredAt,
    lastActiveAt: expiredAt,
    expired: true,
  };

  for (let index = 0; index < MEMBER_COUNTS.length; index++) {
    const createdAt = start + index * 10_000;
    clock.now = createdAt;
    const displayName = "Owner-" + String(index + 1).padStart(2, "0");
    const ownerClient = await connectSeed(service.wsUrl);
    clients.push(ownerClient);
    const owner = await ownerClient.create(displayName);
    const roomClients = [ownerClient];
    const count = MEMBER_COUNTS[index];
    for (let extra = 1; extra < count; extra++) {
      const memberClient = await connectSeed(service.wsUrl);
      clients.push(memberClient);
      await memberClient.join(
        owner.roomCode,
        owner.joinToken,
        displayName + "-M" + extra,
      );
      roomClients.push(memberClient);
    }
    const room: SeededRoom = {
      index,
      code: owner.roomCode,
      displayName,
      owner,
      ownerClient,
      clients: roomClients,
      memberCount: count,
      createdAt,
      lastActiveAt: createdAt,
      expired: false,
    };
    if (count === 0) {
      ownerClient.leave(owner.memberToken);
      await until(async () => {
        const { detail } = await roomDetail(service, token, owner.roomCode);
        return (
          detail !== undefined &&
          detail.members.length === 0 &&
          detail.room.expiresAt !== null
        );
      }, "idle seed room " + owner.roomCode);
      ownerClient.close();
    } else {
      await ownerClient.share(
        owner.memberToken,
        "Seed Video " + String(index + 1).padStart(2, "0"),
        "BV1seed" + String(index + 1).padStart(4, "0"),
      );
    }
    rooms.push(room);
  }
  for (let order = 0; order < BUMP_ORDER.length; order++) {
    const index = BUMP_ORDER[order]!;
    const room = rooms[index]!;
    clock.now = start + 300_000 + order * 10_000;
    await room.ownerClient.share(
      room.owner.memberToken,
      "Seed Video " + String(index + 1).padStart(2, "0") + " active",
      "BV1seed" + String(index + 1).padStart(4, "0"),
    );
    room.lastActiveAt = clock.now;
  }
  clock.now = start + 360_000;
  token = await service.apiLogin();
  return {
    token,
    rooms,
    expired,
    active: rooms.filter((room) => room.memberCount > 0),
    idle: rooms.filter((room) => room.memberCount === 0),
    clock,
    close: allClients,
  };
}
