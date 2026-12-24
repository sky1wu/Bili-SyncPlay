import assert from "node:assert/strict";
import test from "node:test";
import {
  Blocked,
  checkRoute,
  expectedVideo,
  httpBlock,
  navigationBlock,
  seekAdvanced,
  liveResult,
  publicPages,
  RegressionError,
  serialCanary,
  verifyIdentity,
} from "../src/live-policy.js";
import { liveScenario } from "../src/live-canary.js";
import { suites } from "../src/suites.js";

const [video, episode, festival] = publicPages;
test("live targets are distinct, isolated from the deterministic suites and never traced", () => {
  const other = Object.values(suites)
    .flat()
    .map((s) => s.id);
  assert.deepEqual(
    publicPages.map((p) => p.kind),
    ["video", "bangumi", "festival"],
  );
  for (const p of publicPages) {
    const scenario = liveScenario(p);
    assert.ok(scenario.sensitive && !other.includes(scenario.id));
    assert.equal(checkRoute(p, p.url), undefined);
    assert.equal(new URL(p.url).origin, "https://www.bilibili.com");
  }
});

test("the festival player must independently corroborate the BVID and supply its CID", () => {
  const bvid = new URL(festival.url).searchParams.get("bvid")!;
  for (const invalid of [
    undefined,
    { bvid, cid: "" },
    { bvid, cid: "0" },
    { bvid: "BV1wrong", cid: "1" },
  ])
    assert.equal(expectedVideo(festival, invalid), null);
  const id = expectedVideo(festival, { bvid, cid: "621" })!;
  assert.equal(id, bvid + ":621");
  verifyIdentity(id, { url: festival.url + "&cid=621", videoId: id });
  for (const shared of [
    null,
    { url: festival.url, videoId: id },
    { url: festival.url + "&cid=621", videoId: bvid },
    { url: festival.url + "&cid=622", videoId: id },
    { url: festival.url.replace("https:", "http:") + "&cid=621", videoId: id },
  ])
    assert.throws(() => verifyIdentity(id, shared), RegressionError);
  for (const p of [video, episode])
    verifyIdentity(expectedVideo(p)!, {
      url: p.url,
      videoId: expectedVideo(p)!,
    });
});

test("public page gates take precedence over extension assertions", () => {
  assert.equal(httpBlock(200), undefined);
  for (const status of [403, 412, 429]) assert.equal(httpBlock(status), "risk");
  for (const status of [404, 503])
    assert.equal(httpBlock(status), "unavailable");
  assert.equal(httpBlock(401), "login");
  assert.equal(httpBlock(451), "region");
  assert.equal(checkRoute(video, "https://passport.bilibili.com/"), "login");
  assert.equal(checkRoute(video, "https://www.bilibili.com/verify"), "risk");
  assert.equal(checkRoute(video, episode.url), "redirect");
  assert.equal(
    checkRoute(video, video.url.replace("www.", "other.")),
    "redirect",
  );
  assert.equal(checkRoute(video, video.url + "?extra=private"), undefined);
});

test("low-frequency visits are serial, with exactly one visit per page and no retries", async () => {
  const calls: string[] = [];
  let active = false;
  const result = await serialCanary(
    async (page) => {
      assert.equal(active, false);
      active = true;
      calls.push(page.kind);
      await Promise.resolve();
      active = false;
      return liveResult();
    },
    async (ms) => {
      assert.ok(ms >= 15000 && !active);
      calls.push("pause");
    },
  );
  assert.deepEqual(calls, ["video", "pause", "bangumi", "pause", "festival"]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.notRun, []);
});

test("challenge or login stops immediately and never turns a partial run green", async () => {
  for (const reason of ["risk", "login"] as const) {
    const result = await serialCanary(
      async () => liveResult({ error: new Blocked(reason) }),
      async () => assert.fail("must stop"),
    );
    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.notRun, ["bangumi", "festival"]);
    assert.equal(result.results[0].result.outcome, "external-blocked");
  }
});

test("a later block cannot hide a regression and cleanup errors cannot pass as external", async () => {
  const result = await serialCanary(
    async (p) =>
      liveResult({
        error:
          p.kind === "video"
            ? new RegressionError("injection")
            : new Blocked("risk"),
      }),
    async () => {},
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.results[0].result.outcome, "product-failed");
  assert.deepEqual(result.notRun, ["festival"]);
  const invalid = liveResult({
    error: new AggregateError([new Blocked("network")], "private"),
  });
  assert.deepEqual(invalid, { outcome: "infrastructure-error" });
  const aborted = await serialCanary(
    async () => invalid,
    async () => assert.fail("must stop"),
  );
  assert.equal(aborted.exitCode, 1);
  assert.deepEqual(aborted.notRun, ["bangumi", "festival"]);
  const partial = await serialCanary(
    async (p) =>
      p.kind === "bangumi"
        ? liveResult({ error: new Blocked("region") })
        : liveResult(),
    async () => {},
  );
  assert.equal(partial.exitCode, 2);
  assert.equal(partial.results.length, 3);
});

test("navigation failures cannot mask access challenges", () => {
  assert.equal(
    navigationBlock(video, video.url, "risk", null, "unavailable"),
    "risk",
  );
  assert.equal(
    navigationBlock(video, video.url, undefined, "risk", "unavailable"),
    "risk",
  );
  assert.equal(
    navigationBlock(
      video,
      "https://passport.bilibili.com/login",
      undefined,
      null,
      "network",
    ),
    "login",
  );
  assert.equal(
    navigationBlock(video, video.url, "login", null, "network"),
    "login",
  );
  assert.equal(
    navigationBlock(video, video.url, undefined, null, "network"),
    "network",
  );
});

test("seek must exceed natural progress in the player and on the server", () => {
  assert.ok(!seekAdvanced(10, 1, 4200, 14.2, 14.2));
  assert.ok(!seekAdvanced(10, 1.5, 2000, 13, 13));
  assert.ok(!seekAdvanced(10, 1, 300, 13.3, 10.3));
  assert.ok(!seekAdvanced(10, 1, 300, 10.3, 13.3));
  assert.ok(seekAdvanced(10, 1, 300, 13.3, 13.1));
});
