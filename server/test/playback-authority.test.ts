import assert from "node:assert/strict";
import test from "node:test";
import type { PlaybackState } from "@bili-syncplay/protocol";
import {
  decidePlaybackUpdate,
  isCompetingProgress,
} from "../src/playback-authority.js";
import { createPersistedRoom } from "../src/room-store.js";
import type { PersistedRoom, PlaybackAuthority } from "../src/types.js";

const playing: PlaybackState = {
  url: "https://www.bilibili.com/video/BV1xx411c7mD",
  currentTime: 20,
  playState: "playing",
  playbackRate: 1,
  updatedAt: 50_000,
  serverTime: 1_000,
  actorId: "owner",
  seq: 1,
};

const playAuthority: PlaybackAuthority = {
  actorId: playing.actorId,
  kind: "play",
  until: 2_200,
  source: "playback:update",
};

function decide(
  incoming: Partial<PlaybackState>,
  authority: PlaybackAuthority | null = null,
  currentPlayback: PlaybackState | null = playing,
) {
  return decidePlaybackUpdate({
    currentPlayback,
    authority,
    incomingPlayback: {
      ...playing,
      actorId: "guest",
      seq: 2,
      serverTime: 1_100,
      ...incoming,
    },
  });
}

test("only explicit seek and ratechange bypass another actor's authority window", () => {
  for (const [playState, seekKind, rateKind] of [
    ["playing", "seek", "ratechange"],
    ["paused", "pause", "pause"],
    ["buffering", "pause", "pause"],
  ] as const) {
    for (const userInitiated of [undefined, false, true]) {
      for (const naturalEnd of [undefined, false, true]) {
        const frame = { playState, userInitiated, naturalEnd };
        assert.deepEqual(decide(frame, playAuthority), {
          kind: "ignore",
          reason: "authority-window-follow",
        });
        assert.deepEqual(
          decide({ ...frame, syncIntent: "explicit-seek" }, playAuthority),
          {
            kind: "control",
            transition: { authorityKind: seekKind },
          },
        );
        assert.deepEqual(
          decide(
            { ...frame, syncIntent: "explicit-ratechange", playbackRate: 2 },
            playAuthority,
          ),
          {
            kind: "control",
            transition: { authorityKind: rateKind },
          },
        );
      }
    }
  }
});

test("a gesture pause remains a control at the exact end of the window", () => {
  const pause = { playState: "paused", userInitiated: true } as const;
  assert.equal(
    decide({ ...pause, serverTime: playAuthority.until - 1 }, playAuthority)
      .kind,
    "ignore",
  );
  assert.deepEqual(
    decide({ ...pause, serverTime: playAuthority.until }, playAuthority),
    {
      kind: "control",
      transition: { authorityKind: "pause" },
    },
  );
  assert.equal(
    decide({ ...pause, currentTime: 20.15 }, playAuthority).kind,
    "ignore",
  );
  assert.equal(
    decide({ ...pause, currentTime: 20.16 }, playAuthority).kind,
    "control",
  );
});

test("a regressing play is stale across actors unless explicit", () => {
  const regression = { currentTime: 19 };
  assert.deepEqual(decide(regression), {
    kind: "ignore",
    reason: "timeline-regression",
  });
  assert.equal(decide({ ...regression, userInitiated: true }).kind, "ignore");
  assert.equal(
    decide({ ...regression, syncIntent: "explicit-seek" }).kind,
    "control",
  );
  assert.equal(decide({ ...regression, actorId: "owner" }).kind, "observation");
});

test("steady observations stay quiet but only ordinary progress can be overwritten", () => {
  const quiet = { kind: "observation", transition: null };
  assert.deepEqual(decide({ currentTime: 20.1 }), {
    kind: "progress",
    transition: null,
  });
  assert.deepEqual(
    decide({ currentTime: 20, userInitiated: false, naturalEnd: false }),
    { kind: "progress", transition: null },
  );
  for (const changes of [
    { userInitiated: true },
    { naturalEnd: true },
    { playbackRate: 1.005 },
    { currentTime: 19.9 },
  ]) {
    assert.deepEqual(decide(changes), quiet);
  }
  for (const playState of ["paused", "buffering"] as const) {
    const current = { ...playing, playState };
    assert.deepEqual(decide({ playState }, null, current), quiet);
  }
  const pause = { playState: "paused", userInitiated: true } as const;
  assert.deepEqual(decide(pause, null, { ...playing, ...pause }), {
    kind: "control",
    transition: null,
  });
});

test("inferred state changes can set authority without receiving conflict priority", () => {
  for (const [changes, authorityKind] of [
    [{ playState: "paused" }, "pause"],
    [{ playState: "paused", userInitiated: true, naturalEnd: true }, "pause"],
    [{ playState: "buffering", userInitiated: true }, "pause"],
    [{ playbackRate: 1.5 }, "ratechange"],
    [{ currentTime: 22.5 }, "seek"],
    [{ currentTime: 22.49 }, null],
  ] as const) {
    assert.deepEqual(decide(changes), {
      kind: "observation",
      transition: { authorityKind },
    });
  }
  assert.deepEqual(decide({ syncIntent: "explicit-ratechange" }), {
    kind: "control",
    transition: { authorityKind: null },
  });
});

test("a control can retry only across one marked version from a different actor on the same share", () => {
  const sharedVideo = {
    title: "Video",
    videoId: "BV1xx411c7mD",
    url: playing.url,
  };
  const current = {
    ...createPersistedRoom({
      code: "ROOM01",
      joinToken: "original",
      createdAt: 1_000,
    }),
    sharedVideo,
    playback: playing,
  };
  const retry = (changes: Partial<PersistedRoom>) =>
    isCompetingProgress({
      current,
      latest: {
        ...current,
        version: 1,
        progressVersion: 1,
        ...changes,
      },
      actorId: "guest",
      sharedUrl: playing.url,
    });
  assert.equal(
    retry({
      sharedVideo: { ...sharedVideo, url: playing.url + "?from=search" },
    }),
    true,
  );
  for (const changes of [
    { joinToken: "replacement" },
    { version: 2, progressVersion: 2 },
    { progressVersion: undefined },
    { progressVersion: 0 },
    { playback: null },
    { playback: { ...playing, actorId: "guest" } },
    { sharedVideo: null },
    { sharedVideo: { ...sharedVideo, url: playing.url + "?p=2" } },
  ]) {
    assert.equal(retry(changes), false);
  }
});
