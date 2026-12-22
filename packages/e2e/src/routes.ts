import type { Video, RouteKind } from "./site.js";

const base = "https://www.bilibili.com";
export function destination(video: Video) {
  const { kind, bvid, cid, epId } = video;
  if (kind === "bangumi-ss" || kind === "bangumi-ep")
    return { url: base + "/bangumi/play/ep" + epId, videoId: "ep" + epId };
  if (kind === "festival")
    return {
      url: base + "/festival/test?bvid=" + bvid + "&cid=" + cid,
      videoId: bvid + ":" + cid,
    };
  if (kind === "multi-p")
    return { url: base + "/video/" + bvid + "?p=2", videoId: bvid + ":p2" };
  if (kind === "video" || !new URL(video.url).searchParams.has("cid"))
    return { url: base + "/video/" + bvid, videoId: bvid };
  return {
    url: base + "/video/" + bvid + "?cid=" + cid,
    videoId: bvid + ":" + cid,
  };
}

export function pageClass(kind: RouteKind) {
  if (kind === "multi-p") return "video";
  if (kind.startsWith("bangumi")) return "bangumi";
  return kind;
}

export function sourceVideo(v: Video): Video {
  if (v.kind.endsWith("-list") || v.kind.endsWith("-medialist"))
    return { ...v, url: v.url + "&p=2&cid=" + v.cid };
  if (v.kind === "festival")
    return { ...v, url: v.url + "?bvid=BV1xx411c799&cid=999" };
  return v;
}

export function routedVideo(url: string, videos: Video[]) {
  for (const video of videos) {
    if (
      url === video.url ||
      url === sourceVideo(video).url ||
      url === destination(sourceVideo(video)).url
    )
      return video;
  }
  return undefined;
}
