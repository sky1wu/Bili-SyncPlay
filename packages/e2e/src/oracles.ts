import assert from "node:assert/strict";
import type { RoomDetail } from "../../../server/src/admin/types.js";
import type { PopupView } from "./browser.js";
import type { PlaybackState } from "@bili-syncplay/protocol";

export const timing = {
  window: 650,
  timeout: 9000,
  playing: 0.45,
  paused: 0.15,
  maxSkew: 90,
  maxGap: 240,
  // Room playback heartbeats arrive roughly every 2.1 seconds.
  maxHeartbeatGap: 3000,
  maxUpdates: 16,
  maxFlips: 2,
  lateAge: 1600,
  seekTimeout: 3000,
};

export type Frame = Pick<
  PlaybackState,
  "actorId" | "seq" | "playState" | "currentTime" | "playbackRate"
> & {
  side: "owner" | "member";
  direction: "in" | "out";
  at: number;
  age?: number;
  serverTime?: number;
};

export interface Player {
  time: number;
  paused: boolean;
  rate: number;
  ready: number;
  seeking: boolean;
  muted: boolean;
  at: number;
  url: string;
}
export interface Pair {
  at: number;
  duration: number;
  owner: Player;
  member: Player;
}
export interface Expected {
  playing: boolean;
  rate: number;
  minimum?: number;
  seekFrom?: Pair;
  url: string;
  late?: Frame;
}

export function showsSharer(
  view: Pick<PopupView, "members" | "owner">,
  name: string | undefined,
) {
  return (
    !!name &&
    view.members.includes(name) &&
    (view.owner === "Shared by " + name ||
      view.owner === "由 " + name + " 共享")
  );
}

export function matchesRoom(
  view: PopupView,
  detail: Pick<RoomDetail, "room" | "members">,
  video: string | null,
) {
  const { room, members } = detail;
  const names = members.map((m) => m.displayName).sort();
  if (
    !view.connected ||
    !view.joined ||
    view.room !== room.roomCode ||
    room.memberCount !== members.length ||
    JSON.stringify([...view.members].sort()) !== JSON.stringify(names) ||
    view.video !== video
  )
    return false;
  if (!video) return !room.sharedVideo && !view.owner;
  const shared = room.sharedVideo;
  const name = members.find(
    (m) => m.memberId === shared?.sharedByMemberId,
  )?.displayName;
  return (
    !!name &&
    shared?.videoId === video &&
    shared.sharedByDisplayName === name &&
    showsSharer(view, name)
  );
}

export function latePosition(frame: Frame, now: number) {
  if (
    !Number.isFinite(frame.currentTime) ||
    !Number.isFinite(frame.playbackRate) ||
    !Number.isFinite(frame.at) ||
    frame.playState !== "playing" ||
    !Number.isFinite(frame.age) ||
    frame.age === undefined ||
    frame.age < timing.lateAge ||
    frame.playbackRate === 1 ||
    now < frame.at
  )
    throw Error("Late join needs an aged snapshot at a non-default rate");
  return (
    frame.currentTime +
    ((frame.age + now - frame.at) / 1000) * frame.playbackRate
  );
}

export function seekAdvanced(
  start: number,
  rate: number,
  elapsedMs: number,
  player: number,
  peerOrServer: number,
  jump = 2.5,
) {
  const minimum = start + jump + (elapsedMs / 1000) * rate;
  return (
    Number.isFinite(minimum) &&
    elapsedMs >= 0 &&
    rate > 0 &&
    player >= minimum &&
    peerOrServer >= minimum
  );
}

export function accepted(p: Pair, target: Expected) {
  const { owner: a, member: b } = p;
  // Both samples use the driver's monotonic clock, including time spent
  // waiting for the click. Each fixture seek adds five seconds.
  const prior = target.seekFrom;
  if (
    prior &&
    !seekAdvanced(
      prior.owner.time,
      target.rate,
      p.at - prior.at,
      a.time,
      b.time,
      4,
    )
  )
    return false;
  const tolerance = target.playing ? timing.playing : timing.paused;
  if (
    p.duration > timing.maxSkew ||
    ![a, b].every(
      (v) =>
        v.url === target.url &&
        v.ready >= 3 &&
        !v.seeking &&
        v.paused !== target.playing &&
        v.rate === target.rate &&
        v.time >= (target.minimum ?? 0),
    )
  )
    return false;
  if (
    target.late &&
    Math.abs(b.time - latePosition(target.late, p.at)) > tolerance
  )
    return false;
  return Math.abs(a.time - b.time) <= tolerance;
}

export function bothAdvancing(previous: Pair, current: Pair) {
  return (
    current.owner.time > previous.owner.time &&
    current.member.time > previous.member.time
  );
}

export function stableWindow(target: Expected) {
  let first: Pair | undefined, previous: Pair | undefined;
  return (p: Pair) => {
    if (!accepted(p, target)) {
      first = previous = undefined;
      return false;
    }
    if (
      !previous ||
      p.at - previous.at > timing.maxGap ||
      p.at <= previous.at ||
      (target.playing && !bothAdvancing(previous, p))
    )
      first = p;
    previous = p;
    return !!first && p.at - first.at >= timing.window;
  };
}

export function checkTraffic(
  frames: Frame[],
  pairs: Pair[],
  requireUpdate = true,
) {
  const outbound = frames.filter((f) => f.direction === "out");
  if (requireUpdate && !outbound.some((f) => f.side === "owner"))
    assert.fail("No playback update observed");
  if (
    outbound.length > timing.maxUpdates ||
    frames.length > timing.maxUpdates * 4
  )
    assert.fail("Playback message storm");
  const seq = new Map<string, number>();
  if (requireUpdate && outbound.some((f) => f.side === "member"))
    assert.fail("Unexpected reverse playback update");
  for (const f of outbound) {
    if (
      !f.actorId ||
      !Number.isSafeInteger(f.seq) ||
      f.seq <= (seq.get(f.actorId) ?? -1)
    )
      assert.fail("Repeated or stale playback sequence");
    seq.set(f.actorId, f.seq);
  }
  for (const actor of ["owner", "member"] as const) {
    const flips = pairs.filter(
      (p, i) => i > 0 && p[actor].paused !== pairs[i - 1][actor].paused,
    ).length;
    if (flips > timing.maxFlips) assert.fail("Playback oscillation: " + actor);
  }
  return {
    updates: outbound.length,
    snapshots: frames.length - outbound.length,
  };
}
