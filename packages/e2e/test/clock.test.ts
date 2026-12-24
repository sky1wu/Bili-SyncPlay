import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clockVerdict, type ClockEvidence } from "../src/clock-oracle.js";
import { legacyClockControl } from "../src/clock-control.js";
import { windowsOptions } from "../src/windows-local.js";
import { timing, type Frame } from "../src/oracles.js";

const url = "https://www.bilibili.com/video/BV1xx411c710";
function evidence(lead = 0): ClockEvidence {
  const pongs = [5000, 5000, 2700, 200].map((raw, i) => {
    const published = i === 3 ? 3800 : 5000;
    const serverReceiveTime = [84000, 99000, 111500, 124000][i];
    return {
      at: i * 15000,
      window: i + 1,
      out: raw + 1,
      in: raw - 1,
      raw,
      published,
      popup: published,
      serverReceiveTime,
      serverSendTime: serverReceiveTime,
    };
  });
  const data: ClockEvidence = {
    start: 16000,
    end: 47000,
    server: {
      begin: 100000,
      now: 126000,
      elapsed: 31000,
      reads: 130,
      reversed: false,
    },
    owner: structuredClone(pongs),
    member: pongs,
    frames: [],
    samples: [],
    advances: [],
  };
  for (let i = 0; i < 8; i++) {
    const at = 30200 + i * 2100,
      serverTime = 112000 + i * 1750;
    const frame: Frame = {
      seq: i + 1,
      actorId: "owner",
      playState: "playing",
      currentTime: i * 2.1,
      playbackRate: 1,
      serverTime,
      at,
      side: "member",
      direction: "in",
    };
    data.frames.push(
      { ...frame, at: at - 1, side: "owner", direction: "out", serverTime: 0 },
      frame,
    );
    data.advances.push({
      at: at + 1,
      seq: i + 1,
      actorId: "owner",
      serverTime,
      elapsedMs: lead * 1000,
    });
    for (let t = at; t < at + 2100; t += 100) {
      const player = {
        at: t,
        time: t / 1000,
        muted: true,
        rate: 1,
        ready: 4,
        seeking: false,
        paused: false,
        url,
      };
      data.samples.push({
        at: t,
        duration: 4,
        owner: player,
        member: { ...player, time: player.time + lead },
      });
    }
  }
  return data;
}

test("clock command distinguishes controls and cannot silently run a load check", () => {
  assert.deepEqual(windowsOptions(["clock", "chrome"]), {
    browser: "chrome",
    clock: "current",
    sync: false,
  });
  assert.deepEqual(windowsOptions(["clock", "edge", "--legacy"]), {
    browser: "edge",
    clock: "legacy",
    sync: false,
  });
  for (const args of [
    ["clock"],
    ["clock", "chromium"],
    ["clock", "edge", "--sync"],
    ["clock", "edge", "--legacy", "extra"],
    ["chrome", "--legacy"],
  ])
    assert.throws(() => windowsOptions(args));
});

test("every lagged version needs a sustained lead and actual overcompensation", () => {
  assert.equal(clockVerdict(evidence(), url).verdict, "converged");
  assert.equal(
    clockVerdict(evidence(2), url).verdict,
    "sustained-overprediction",
  );
  const short = evidence(2);
  short.advances[3].elapsedMs = timing.playing * 1000;
  assert.equal(clockVerdict(short, url).verdict, "diverged");
  const intermittent = evidence(timing.playing + 0.01);
  intermittent.samples[34].member.time -= 0.02;
  assert.equal(clockVerdict(intermittent, url).verdict, "diverged");
  assert.equal(clockVerdict(evidence(-2), url).verdict, "diverged");
});

test("stable machine bias cancels when comparing measured changes", () => {
  for (const bias of [-900, 200])
    for (const lead of [0, 2]) {
      const data = evidence(lead);
      for (const p of [...data.owner, ...data.member]) {
        p.out += bias;
        p.in += bias;
        p.raw = p.raw! + bias;
        p.published += bias;
        p.popup = p.published;
      }
      assert.equal(
        clockVerdict(data, url).verdict,
        lead ? "sustained-overprediction" : "converged",
      );
    }
});

test("a jump after a stall cannot prove continuous playback", () => {
  for (const lead of [0, 2]) {
    const data = evidence(lead);
    for (const pair of data.samples.slice(0, 20)) {
      pair.owner.time = 30;
      pair.member.time = 30 + lead;
    }
    assert.throws(() => clockVerdict(data, url), /Stalled/);
  }
});

test("losing an entire paired heartbeat invalidates either outcome", () => {
  for (const lead of [0, 2]) {
    const d = evidence(lead);
    d.frames.splice(6, 2);
    d.advances.splice(3, 1);
    assert.throws(() => clockVerdict(d, url), /version/);
  }
});

test("invalid fixtures cannot earn a pass or an expected negative result", () => {
  const faults: Array<(d: ClockEvidence) => void> = [
    (d) => {
      d.server.reversed = true;
    },
    (d) => {
      d.server.elapsed = 5000;
    },
    (d) => {
      d.server.now += 500;
    },
    (d) => {
      delete d.member[2].popup;
    },
    (d) => {
      d.member[1].out += 800;
    },
    (d) => {
      d.owner.pop();
    },
    (d) => {
      d.member[2].serverReceiveTime = 1;
    },
    (d) => {
      for (const p of d.member) {
        p.published = p.popup = p.raw!;
      }
    },
    (d) => {
      for (const p of d.owner) {
        p.raw = p.out = p.in = 5000;
      }
    },
    (d) => {
      d.member[2].window = 1;
    },
    (d) => {
      d.frames[3].serverTime = 1;
    },
    (d) => {
      d.frames[3].seq = 1;
    },
    (d) => {
      d.frames[3].actorId = "other";
    },
    (d) => {
      d.frames.splice(6, 1);
    },
    (d) => {
      d.frames.splice(7, 1);
    },
    (d) => {
      d.frames.splice(-2);
      d.advances.pop();
    },
    (d) => {
      d.advances.pop();
    },
    (d) => {
      d.samples.splice(20, 9);
    },
    (d) => {
      d.samples[5].duration = 999;
    },
    (d) => {
      d.samples[50].member.paused = true;
    },
    (d) => {
      d.samples.length = 0;
    },
  ];
  for (const lead of [0, 2])
    for (const fault of faults) {
      const d = evidence(lead);
      fault(d);
      assert.throws(() => clockVerdict(d, url), String(fault));
    }
});

test("the legacy control requires one exact match and restores the isolated input", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "clock-control-"));
  t.after(() => rm(dir, { recursive: true }));
  const background = join(dir, "extension", "src", "background");
  await mkdir(background, { recursive: true });
  const path = join(background, "clock-controller.ts");
  const line =
    "return extrapolatePlayingRoomState(state, now - playbackAnchor!.atMs);";
  await writeFile(path, line + line);
  await assert.rejects(legacyClockControl(dir), /compensation changed/);
  await writeFile(path, line);
  const restore = await legacyClockControl(dir);
  assert.match(
    await readFile(path, "utf8"),
    /estimatedServerNow - state.playback.serverTime/,
  );
  await restore();
  assert.equal(await readFile(path, "utf8"), line);
});
