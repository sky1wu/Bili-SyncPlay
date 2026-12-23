import { until } from "../../../bench/spike/runtime.mjs";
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

export type RoomItem = {
  roomCode: string;
  createdAt: number;
  lastActiveAt: number;
  memberCount: number;
  isActive: boolean;
  expiresAt: number | null;
  ownerDisplayName: string | null;
  sharedVideo: unknown | null;
};

export async function listRooms(
  service: AdminService,
  token: string,
  query: Record<string, string | number | boolean> = {},
) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    params.set(key, String(value));
  const suffix = params.size ? "?" + params.toString() : "";
  const result = await service.api(token, "rooms" + suffix);
  if (result.status !== 200) throw Error("Room list fixture failed");
  return result.data as unknown as {
    items: RoomItem[];
    pagination: { page: number; pageSize: number; total: number };
  };
}

export async function roomDetail(
  service: AdminService,
  token: string,
  code: string,
) {
  const result = await service.api(token, "rooms/" + encodeURIComponent(code));
  return {
    status: result.status,
    detail: result.data as unknown as
      | {
          room: RoomItem;
          members: Array<{
            sessionId: string;
            memberId: string;
            displayName: string;
          }>;
          recentEvents: unknown[];
        }
      | undefined,
  };
}

export async function eventList(
  service: AdminService,
  token: string,
  query: Record<string, string | number | boolean> = {},
) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    params.set(key, String(value));
  const suffix = params.size ? "?" + params.toString() : "";
  const result = await service.api(token, "events" + suffix);
  if (result.status !== 200) throw Error("Event list fixture failed");
  return result.data as unknown as {
    items: Array<{
      id: string;
      event: string;
      roomCode: string | null;
      sessionId: string | null;
      remoteAddress: string | null;
      origin: string | null;
      result: string | null;
      details: Record<string, unknown>;
    }>;
    total: number;
  };
}

export async function auditList(
  service: AdminService,
  token: string,
  query: Record<string, string | number | boolean> = {},
) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    params.set(key, String(value));
  const suffix = params.size ? "?" + params.toString() : "";
  const result = await service.api(token, "audit-logs" + suffix);
  if (result.status !== 200) throw Error("Audit list fixture failed");
  return result.data as unknown as {
    items: Array<{
      id: string;
      action: string;
      targetType: string;
      targetId: string;
      result: string;
      reason?: string;
      request?: Record<string, unknown>;
    }>;
    total: number;
  };
}

const MEMBER_COUNTS = [
  1, 0, 3, 2, 0, 4, 1, 2, 0, 3, 1, 0, 2, 4, 1, 0, 3, 2, 1, 0, 4, 2, 3,
];
const BUMP_ORDER = [2, 6, 10, 14, 18, 22];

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
  const expired: SeededRoom = {
    index: -1,
    code: expiredIdentity.roomCode,
    displayName: "ExpiredOwner",
    owner: expiredIdentity,
    ownerClient: expiredClient,
    clients: [expiredClient],
    memberCount: 0,
    createdAt: start - 30 * 60_000,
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
