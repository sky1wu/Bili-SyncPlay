import { isBareMozExtensionOrigin } from "../origin.js";

// The two store listings use the same URL scheme. Never expose arbitrary
// Origin headers or per-install Firefox UUIDs as labels.
export const HEARTBEAT_ORIGINS = [
  "chrome",
  "edge",
  "firefox",
  "other",
] as const;

export function heartbeatOrigin(
  origin: string | null,
): (typeof HEARTBEAT_ORIGINS)[number] {
  switch (origin) {
    case "chrome-extension://lbmckljnginagfabglpfdepofoglfdkj":
      return "chrome";
    case "chrome-extension://cpgcalajpoihfgfeidmnijcdimnjniam":
      return "edge";
    default:
      return isBareMozExtensionOrigin(origin) ? "firefox" : "other";
  }
}

const WINDOW_MS = 15 * 60_000;
export const MAX_HEARTBEAT_TIMEOUTS = 16_384;

// Store individual occurrences so a repeat becomes the first occurrence
// when its predecessor expires. A ring bounds even a single member's retries.
export function createHeartbeatTimeoutWindow(now = () => performance.now()) {
  const entries: Array<{ at: number; memberId: string } | undefined> = [];
  let head = 0;
  let size = 0;
  let lastEvictedAt = -Infinity;

  function removeOldest() {
    entries[head] = undefined;
    head = (head + 1) % MAX_HEARTBEAT_TIMEOUTS;
    size--;
  }

  // Drain on writes as well as reads, even when nobody scrapes /metrics.
  function expire(cutoff: number) {
    while (size && entries[head]!.at <= cutoff) removeOldest();
  }

  return {
    record(memberId: string) {
      const at = now();
      expire(at - WINDOW_MS);
      if (size === MAX_HEARTBEAT_TIMEOUTS) {
        lastEvictedAt = entries[head]!.at;
        removeOldest();
      }
      entries[(head + size) % MAX_HEARTBEAT_TIMEOUTS] = { at, memberId };
      size++;
    },
    snapshot() {
      const cutoff = now() - WINDOW_MS;
      expire(cutoff);
      const members = new Set<string>();
      for (let i = 0; i < size; i++) {
        members.add(entries[(head + i) % MAX_HEARTBEAT_TIMEOUTS]!.memberId);
      }
      return {
        members: members.size,
        repeats: size - members.size,
        truncated: lastEvictedAt > cutoff,
      };
    },
  };
}
