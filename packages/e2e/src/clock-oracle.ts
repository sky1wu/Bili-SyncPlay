import assert from "node:assert/strict";
import { CLOCK_SYNC_INTERVAL_MS } from "../../../extension/src/background/clock-sync.js";
import { duration, offset } from "../../../bench/spike/clock.mjs";
import {
  accepted,
  bothAdvancing,
  timing,
  type Frame,
  type Pair,
} from "./oracles.js";

export interface Pong {
  at: number;
  window: number;
  out: number;
  in: number;
  published: number;
  popup?: number;
  raw?: number;
  snapshot?: { serverTime: number; seq: number; actorId: string };
  serverReceiveTime: number;
  serverSendTime: number;
}

export const rawOffset = (p: Pong) => (p.out + p.in) / 2;
const tolerance = timing.playing * 1000;
const calibrationToleranceMs = 100;

export function calibration(pongs: Pong[]) {
  assert.equal(pongs.length, 2, "Need two fixed pongs");
  for (const [i, p] of pongs.entries()) {
    assert.ok(
      p.window === i + 1 &&
        p.popup === p.published &&
        Math.abs(rawOffset(p) - rawOffset(pongs[0])) < calibrationToleranceMs &&
        Math.abs(p.published - rawOffset(p)) < calibrationToleranceMs,
      "Unstable fixed clock",
    );
  }
}

export interface Advance {
  at: number;
  elapsedMs: number;
  seq: number;
  actorId: string;
  serverTime: number;
}

export interface ClockEvidence {
  advances: Advance[];
  owner: Pong[];
  member: Pong[];
  start: number;
  end: number;
  server: {
    begin: number;
    now: number;
    reads: number;
    reversed: boolean;
    elapsed: number;
  };
  frames: Frame[];
  samples: Pair[];
}

// All 'at' markers come from the Windows harness monotonic clock. Only compare
// server stamps to other server stamps, and player positions to each other.
export function clockVerdict(data: ClockEvidence, url: string) {
  const { start, end, server, frames, samples } = data;
  assert.ok(
    offset >= Math.max(5000, 4 * tolerance) &&
      duration >= 2 * CLOCK_SYNC_INTERVAL_MS &&
      duration > offset,
  );
  assert.ok(
    end - start >= duration &&
      server.elapsed >= duration &&
      server.reads > 0 &&
      server.reversed === false &&
      Number.isFinite(server.elapsed) &&
      Math.abs(server.now - server.begin - (server.elapsed - offset)) < 10,
    "Invalid server clock",
  );
  for (const pongs of [data.owner, data.member]) {
    calibration(pongs.slice(0, 2));
    assert.equal(pongs.length, 4, "Missing pong");
    for (const [i, p] of pongs.entries()) {
      assert.ok(
        p.window === i + 1 &&
          p.popup === p.published &&
          Number.isFinite(rawOffset(p)) &&
          p.raw === rawOffset(p) &&
          Number.isFinite(p.published) &&
          Number.isSafeInteger(p.serverReceiveTime) &&
          Number.isSafeInteger(p.serverSendTime) &&
          p.serverReceiveTime <= p.serverSendTime &&
          p.in <= p.out &&
          (i < 2 ? p.at < start : p.at >= start && p.at <= end),
        "Invalid pong",
      );
      if (i)
        assert.ok(
          Math.abs(p.at - pongs[i - 1].at - CLOCK_SYNC_INTERVAL_MS) < 1000 &&
            p.serverReceiveTime >= pongs[i - 1].serverSendTime,
          "Pong clock reversed",
        );
    }
    assert.ok(
      pongs[1].serverSendTime <= server.begin &&
        pongs[2].serverReceiveTime >= server.begin &&
        pongs[3].serverSendTime <= server.now,
      "Pongs do not span the injected clock drift",
    );
    // The server advances by (duration - offset) while its injected bias
    // falls to zero. These two stamps are from that same logical clock.
    for (const p of pongs.slice(2)) {
      const fraction = (p.serverSendTime - server.begin) / (duration - offset);
      // A constant host/guest bias is already present during calibration.
      const expected = rawOffset(pongs[1]) - offset * Math.min(1, fraction);
      assert.ok(
        Math.abs(rawOffset(p) - expected) < calibrationToleranceMs,
        "Unexpected drift slope",
      );
    }
    assert.ok(
      rawOffset(pongs[2]) < rawOffset(pongs[1]) &&
        rawOffset(pongs[3]) < rawOffset(pongs[2]),
      "Missing drift",
    );
  }
  const lagged = data.member
    .slice(2)
    .filter((p) => p.published - rawOffset(p) > tolerance);
  assert.ok(
    lagged.length && lagged.at(-1) === data.member.at(-1),
    "No measured lag",
  );
  const from = lagged[0].at;
  for (const side of ["member", "owner"]) {
    let previous = -Infinity;
    for (const f of frames.filter(
      (f) => f.direction === "in" && f.side === side,
    )) {
      assert.ok(
        typeof f.serverTime === "number" && f.serverTime >= previous,
        "Playback time reversed",
      );
      previous = f.serverTime;
    }
  }
  const all = frames.filter(
    (f) =>
      f.direction === "in" && f.side === "member" && f.playState === "playing",
  );
  for (const [i, f] of all.entries()) {
    const prior = all[i - 1];
    assert.ok(
      Number.isSafeInteger(f.serverTime) &&
        Number.isSafeInteger(f.seq) &&
        f.actorId &&
        (!prior ||
          (f.serverTime! >= prior.serverTime! &&
            f.actorId === prior.actorId &&
            f.seq === prior.seq + 1)),
      "Invalid playback version",
    );
  }
  const updates = all.filter((f) => f.at >= from && f.at <= end);
  assert.ok(updates.length >= 2, "Missing continuous playing snapshots");
  assert.ok(
    !frames.some(
      (f) => f.at >= from && f.side === "member" && f.direction === "out",
    ),
    "Reverse broadcast",
  );
  for (const f of frames.filter(
    (f) => f.at >= from && f.at <= end && f.direction === "out",
  )) {
    assert.ok(
      f.side === "owner" &&
        f.playState === "playing" &&
        updates.some((u) => u.seq === f.seq && u.actorId === f.actorId),
      "Unmatched owner broadcast",
    );
  }
  const windows = updates.map((f, i) => {
    const next = updates[i + 1]?.at ?? end;
    const previous = updates[i - 1]?.at ?? from;
    assert.ok(
      f.serverTime! >= server.begin &&
        f.serverTime! <= server.now &&
        f.playbackRate === 1 &&
        f.at - previous < timing.maxHeartbeatGap &&
        next - f.at < timing.maxHeartbeatGap &&
        frames.some(
          (o) =>
            o.side === "owner" &&
            o.direction === "out" &&
            o.playState === "playing" &&
            o.actorId === f.actorId &&
            o.seq === f.seq &&
            o.currentTime === f.currentTime,
        ),
      "Missing matching owner update",
    );
    const group = samples.filter((p) => p.at >= f.at && p.at < next);
    assert.ok(
      group.length > 1 &&
        group[0].at - f.at <= timing.maxGap &&
        next - group.at(-1)!.at <= timing.maxGap &&
        group.at(-1)!.at - group[0].at >= timing.window,
      "Insufficient player samples",
    );
    for (const [j, p] of group.entries()) {
      const last = group[j - 1];
      assert.ok(
        p.duration <= timing.maxSkew &&
          (!last || (p.at > last.at && p.at - last.at <= timing.maxGap)) &&
          [p.owner, p.member].every(
            (v) =>
              v.url === url &&
              !v.paused &&
              v.ready >= 3 &&
              !v.seeking &&
              v.muted &&
              Number.isFinite(v.time),
          ),
        "Invalid player sample",
      );
    }
    assert.ok(
      group.every((p, j) => j === 0 || bothAdvancing(group[j - 1], p)),
      "Stalled media",
    );
    const applied = data.advances.find(
      (a) =>
        a.actorId === f.actorId &&
        a.seq === f.seq &&
        a.serverTime === f.serverTime &&
        a.at >= f.at &&
        a.at < next,
    );
    assert.ok(
      applied && Number.isFinite(applied.elapsedMs),
      "Missing snapshot compensation",
    );
    const deltas = group.map((p) => p.member.time - p.owner.time);
    return {
      seq: f.seq,
      serverTime: f.serverTime,
      count: group.length,
      advanceMs: applied.elapsedMs,
      minLead: Math.min(...deltas),
      maxLead: Math.max(...deltas),
      converged: group.every((p) =>
        accepted(p, { url, playing: true, rate: 1 }),
      ),
    };
  });
  return {
    lagMs: lagged.map((p) => p.published - rawOffset(p)),
    windows,
    verdict: windows.every((w) => w.converged)
      ? "converged"
      : windows.every(
            (w) => w.minLead > timing.playing && w.advanceMs > tolerance,
          )
        ? "sustained-overprediction"
        : "diverged",
  };
}
