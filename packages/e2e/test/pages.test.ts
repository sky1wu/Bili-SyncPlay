import test from "node:test";
import assert from "node:assert/strict";
import { parseBilibiliVideoRef } from "@bili-syncplay/protocol";
import { catalog } from "../src/catalog.js";
import { verifyPageScope } from "../src/operations.js";
import {
  destination,
  pageClass,
  routedVideo,
  sourceVideo,
} from "../src/routes.js";
import { videos } from "../src/site.js";

test("the page matrix rejects lost routes, popup actions and lifecycle variants", () => {
  const required = catalog
    .filter((op) => {
      const id = Number(op.requirementId.slice(-3));
      return (id >= 10 && id <= 18) || id === 20 || (id >= 24 && id <= 28);
    })
    .map((o) => o.operationKey);
  assert.equal(verifyPageScope(required), 105);
  for (const key of required) {
    assert.throws(
      () => verifyPageScope(required.filter((k) => k !== key)),
      /missing or unexpected/,
    );
  }
  assert.throws(() =>
    verifyPageScope([...required, "room.late-join.playback-age"]),
  );
});
test("route fixtures support nine families and independently derived landing pages", () => {
  assert.equal(new Set(videos.map((v) => pageClass(v.kind))).size, 9);
  for (const v of videos) {
    const src = sourceVideo(v);
    const target = destination(src);
    assert.equal(routedVideo(src.url, videos), v);
    assert.equal(routedVideo(target.url, videos), v);
    assert.equal(parseBilibiliVideoRef(target.url)?.videoId, target.videoId);
    assert.equal(
      routedVideo(
        target.url.replace("www.bilibili.com", "other.invalid"),
        videos,
      ),
      undefined,
    );
  }
});
test("all six list paths require bvid and keep cid ahead of p", () => {
  const lists = videos.filter((v) => v.url.includes("?bvid="));
  assert.equal(lists.length, 6);
  for (const v of lists) {
    assert.equal(parseBilibiliVideoRef(v.url.split("?")[0]), null);
    assert.deepEqual(parseBilibiliVideoRef(sourceVideo(v).url), {
      videoId: v.bvid + ":" + v.cid,
      normalizedUrl:
        "https://www.bilibili.com/video/" + v.bvid + "?cid=" + v.cid,
    });
  }
});
