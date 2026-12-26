import type { RoomState } from "@bili-syncplay/protocol";

export const PENDING_LOCAL_SHARE_TIMEOUT_MS = 10000;

export interface PendingLocalShareState {
  pendingLocalShareUrl: string | null;
  pendingLocalShareExpiresAt: number | null;
  pendingLocalShareTimer: number | null;
}

export interface PendingLocalShareCleanupPlan {
  nextState: PendingLocalShareState;
  hadPendingLocalShare: boolean;
  shouldCancelTimer: boolean;
}

export type RoomLifecycleAction = "create-room" | "join-room" | "leave-room";

export type IncomingRoomStateDecision =
  | {
      kind: "ignore-stale";
    }
  | {
      kind: "apply";
      previousSharedUrl: string | null;
      confirmedPendingLocalShare: boolean;
    };

/**
 * `now` must come from a MONOTONIC clock (`performance.now()`), not `Date.now()`.
 * The deadline it produces is only ever compared against another reading of the
 * same clock by {@link getActivePendingLocalShareUrl}, so the two together
 * measure an elapsed duration — and a wall clock does not measure durations. See
 * that function for what a clock step does to this marker.
 */
export function createPendingLocalShareExpiry(
  now: number,
  timeoutMs = PENDING_LOCAL_SHARE_TIMEOUT_MS,
): number {
  return now + timeoutMs;
}

/**
 * `now` must be read from the same monotonic clock that produced
 * `pendingLocalShareExpiresAt` (see {@link createPendingLocalShareExpiry}).
 *
 * On a wall clock a backward step inside the timeout window makes this keep
 * answering "still pending" past the deadline, and the backstop does not save
 * it: the expiry timer's callback re-runs this same check and, finding the
 * marker still live, declines to clear it. That timer is one-shot and does not
 * re-arm, so the marker leaks for the rest of the session and blocks every
 * subsequent auto-share.
 */
export function getActivePendingLocalShareUrl(args: {
  pendingLocalShareUrl: string | null;
  pendingLocalShareExpiresAt: number | null;
  now: number;
}): string | null {
  const { pendingLocalShareUrl, pendingLocalShareExpiresAt, now } = args;
  if (!pendingLocalShareUrl || pendingLocalShareExpiresAt === null) {
    return null;
  }
  return pendingLocalShareExpiresAt > now ? pendingLocalShareUrl : null;
}

export function shouldClearPendingLocalShareOnServerUrlChange(args: {
  currentServerUrl: string;
  nextServerUrl: string;
  pendingLocalShareExpiresAt: number | null;
}): boolean {
  return (
    args.pendingLocalShareExpiresAt !== null &&
    args.currentServerUrl !== args.nextServerUrl
  );
}

export function clearPendingLocalShareState(): PendingLocalShareState {
  return {
    pendingLocalShareUrl: null,
    pendingLocalShareExpiresAt: null,
    pendingLocalShareTimer: null,
  };
}

export function preparePendingLocalShareCleanup(
  state: PendingLocalShareState,
): PendingLocalShareCleanupPlan {
  return {
    nextState: clearPendingLocalShareState(),
    hadPendingLocalShare:
      Boolean(state.pendingLocalShareUrl) ||
      state.pendingLocalShareExpiresAt !== null,
    shouldCancelTimer: state.pendingLocalShareTimer !== null,
  };
}

export function decideIncomingRoomState(args: {
  currentRoomState: RoomState | null;
  normalizedPendingLocalShareUrl: string | null;
  normalizedIncomingSharedUrl: string | null;
}): IncomingRoomStateDecision {
  const {
    currentRoomState,
    normalizedPendingLocalShareUrl,
    normalizedIncomingSharedUrl,
  } = args;

  if (
    normalizedPendingLocalShareUrl &&
    normalizedIncomingSharedUrl !== normalizedPendingLocalShareUrl
  ) {
    return { kind: "ignore-stale" };
  }

  return {
    kind: "apply",
    previousSharedUrl: currentRoomState?.sharedVideo?.url ?? null,
    confirmedPendingLocalShare:
      normalizedPendingLocalShareUrl !== null &&
      normalizedIncomingSharedUrl === normalizedPendingLocalShareUrl,
  };
}

export function isSharedVideoChange(
  previousSharedUrl: string | null,
  nextState: RoomState,
): boolean {
  return previousSharedUrl !== (nextState.sharedVideo?.url ?? null);
}
