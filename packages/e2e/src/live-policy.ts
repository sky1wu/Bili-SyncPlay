import { setTimeout as sleep } from "node:timers/promises";
import { parseBilibiliVideoRef } from "@bili-syncplay/protocol";

// Fixed public targets only. Never accept a URL, cookies or a profile from CLI.
export const publicTargets = {
  video: { kind: "video", url: "https://www.bilibili.com/video/BV1KaRFYWESZ/" },
  bangumi: {
    kind: "bangumi",
    url: "https://www.bilibili.com/bangumi/play/ep30478",
  },
  festival: {
    kind: "festival",
    url: "https://www.bilibili.com/festival/2026zhsk?bvid=BV1nvX5BgE1a",
  },
} as const;

// A login gate ends the run, so probe the public festival before the episode.
export const publicPages = [
  publicTargets.video,
  publicTargets.festival,
  publicTargets.bangumi,
] as const;
export type PublicPage = (typeof publicPages)[number];
type Block =
  | "risk"
  | "login"
  | "region"
  | "unavailable"
  | "network"
  | "player"
  | "redirect"
  | "media-policy";
type Regression = "injection" | "popup" | "share" | "identity" | "playback";
export class Blocked extends Error {
  constructor(readonly reason: Block) {
    super(reason);
  }
}
export class RegressionError extends Error {
  constructor(readonly reason: Regression) {
    super(reason);
  }
}

export function liveResult(failure?: { error: unknown }) {
  if (!failure) return { outcome: "passed" } as const;
  const { error } = failure;
  if (error instanceof Blocked)
    return { outcome: "external-blocked", reason: error.reason } as const;
  if (error instanceof RegressionError)
    return { outcome: "product-failed", reason: error.reason } as const;
  // An incomplete check (including failed cleanup) has no site verdict.
  return { outcome: "infrastructure-error" } as const;
}
type Result = ReturnType<typeof liveResult>;

export async function serialCanary(
  visit: (page: PublicPage) => Promise<Result>,
  wait: (ms: number) => Promise<unknown> = sleep,
) {
  const results: { kind: PublicPage["kind"]; result: Result }[] = [];
  let exitCode = 0;
  for (const target of publicPages) {
    if (results.length) await wait(15000);
    const result = await visit(target);
    results.push({ kind: target.kind, result });
    if (result.outcome === "infrastructure-error") {
      exitCode = 1;
      break;
    }
    if (result.outcome === "product-failed") exitCode = 1;
    if (result.outcome === "external-blocked") {
      if (!exitCode) exitCode = 2;
      if (result.reason === "risk" || result.reason === "login") break;
    }
  }
  return {
    results,
    exitCode,
    notRun: publicPages.slice(results.length).map((p) => p.kind),
  };
}

export function httpBlock(status: number): Block | undefined {
  if ([403, 412, 429].includes(status)) return "risk";
  if (status === 401) return "login";
  if (status === 451) return "region";
  if (status < 200 || status >= 300) return "unavailable";
}

// Only fixed labels cross into the report, including for foreign redirects.
export function documentRoute(target: PublicPage, location: string) {
  const url = URL.parse(location);
  if (!url) return "invalid";
  if (
    url.hostname === "passport.bilibili.com" ||
    url.pathname.startsWith("/login")
  )
    return "login";
  if (
    /captcha|geetest|verify|risk|challenge|safecenter/i.test(
      url.hostname + url.pathname,
    )
  )
    return "risk";
  const expected = new URL(target.url);
  if (url.origin !== expected.origin) return "other-origin";
  if (
    url.pathname.replace(/\/+$/, "") !== expected.pathname.replace(/\/+$/, "")
  )
    return "other-path";
  return url.search === expected.search ? "target" : "changed-query";
}

export function checkRoute(
  target: PublicPage,
  location: string,
): Block | undefined {
  const route = documentRoute(target, location);
  if (route === "login" || route === "risk") return route;
  if (route !== "target" && route !== "changed-query") return "redirect";
}

// A challenge is terminal even when the response is a 5xx or navigation timed out.
export function navigationBlock(
  target: PublicPage,
  location: string,
  signal: Block | undefined,
  visible: Block | null,
  fallback?: Block,
): Block | undefined {
  const route = checkRoute(target, location);
  const candidates = [signal, route, visible, fallback];
  if (candidates.includes("risk")) return "risk";
  if (candidates.includes("login")) return "login";
  return visible ?? fallback ?? route;
}

export function seekAdvanced(
  start: number,
  rate: number,
  elapsedMs: number,
  player: number,
  server: number,
) {
  const minimum = start + 2.5 + (elapsedMs / 1000) * rate;
  return (
    Number.isFinite(minimum) &&
    elapsedMs >= 0 &&
    rate > 0 &&
    player >= minimum &&
    server >= minimum
  );
}

export function expectedVideo(
  target: PublicPage,
  active?: { bvid?: string; cid?: string },
) {
  const pinned = parseBilibiliVideoRef(target.url)!;
  if (target.kind !== "festival") return pinned.videoId;
  // Festival address bars can stay frozen while the actual player switches.
  if (
    !active ||
    active.bvid !== pinned.videoId ||
    !active.cid ||
    !/^[1-9]\d*$/.test(active.cid)
  )
    return null;
  return active.bvid + ":" + active.cid;
}

export function verifyIdentity(
  expected: string,
  shared: { url: string; videoId: string } | null,
) {
  const url = URL.parse(shared?.url ?? "");
  if (
    !url ||
    url.origin !== "https://www.bilibili.com" ||
    shared?.videoId !== expected ||
    parseBilibiliVideoRef(shared.url)?.videoId !== expected
  )
    throw new RegressionError("identity");
}
