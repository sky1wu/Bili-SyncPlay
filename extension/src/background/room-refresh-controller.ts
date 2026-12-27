import type { ClientMessage } from "@bili-syncplay/protocol";
import type { ConnectionState, RoomSessionState } from "./runtime-state";
import { isSocketWritable } from "./socket-manager";

// All tabs, delta repairs and failed shares spend the same socket's budget
// (six requests per ten seconds by default). A reply never refills it.
const MIN_REQUEST_INTERVAL_MS = 3_000;
const BOOTSTRAP_GRACE_MS = 3_000;
const REFRESH_TIMEOUT_MS = 3_000;

type Demand = "read" | "repair" | "retry";
export type RoomRefreshController = ReturnType<
  typeof createRoomRefreshController
>;

export function createRoomRefreshController(args: {
  connectionState: Pick<
    ConnectionState,
    "connected" | "socket" | "socketGeneration"
  >;
  roomSessionState: Pick<
    RoomSessionState,
    "roomCode" | "memberToken" | "pendingJoinRequestSent"
  >;
  sendToServer: (message: ClientMessage) => void;
  getMonotonicNow?: () => number;
}) {
  const { connectionState: connection, roomSessionState: room } = args;
  let lastSocket: number | undefined;
  let nextSendAt = -Infinity;
  type Work = {
    isCurrent: () => boolean;
    unanswered: number;
    suppressedByShare: boolean;
    next: {
      timer: ReturnType<typeof globalThis.setTimeout>;
      demand: Demand;
    } | null;
  };
  let active: Work | null = null;

  function clearTimer(work: Work) {
    if (work.next) globalThis.clearTimeout(work.next.timer);
    work.next = null;
  }

  // A room change retires the work. Only a new socket resets the budget.
  function cancel() {
    if (active) clearTimer(active);
    active = null;
  }

  function currentWork(): Work {
    if (active?.isCurrent()) return active;
    cancel();
    const { socketGeneration } = connection;
    const { roomCode, memberToken } = room;
    active = {
      isCurrent: () =>
        connection.socketGeneration === socketGeneration &&
        room.roomCode === roomCode &&
        room.memberToken === memberToken,
      unanswered: 0,
      suppressedByShare: false,
      next: null,
    };
    return active;
  }

  function schedule(demand: Demand, delayMs = 0): void {
    const { memberToken, roomCode } = room;
    const { socketGeneration } = connection;
    if (
      !connection.connected ||
      !isSocketWritable(connection.socket) ||
      room.pendingJoinRequestSent ||
      !roomCode ||
      !memberToken
    )
      return;

    const work = currentWork();
    const now = args.getMonotonicNow?.() ?? performance.now();
    const remaining = Math.max(
      delayMs,
      lastSocket === socketGeneration ? nextSendAt - now : 0,
    );
    // An earlier read can return a snapshot taken before the latest tab
    // opened and missed a push (#229). A repair cannot replace that tab's read.
    if (remaining > 0 && work.next?.demand === "read") return;
    clearTimer(work);
    if (remaining > 0) {
      defer(demand, remaining);
      return;
    }

    lastSocket = socketGeneration;
    nextSendAt = now + MIN_REQUEST_INTERVAL_MS;
    work.unanswered++;
    // Retry a lost read once, even after a final pause. Never poll idle rooms.
    if (demand !== "retry") defer("retry", REFRESH_TIMEOUT_MS);
    args.sendToServer({ type: "sync:request", payload: { memberToken } });

    function defer(reason: Demand, delay: number) {
      const timer = globalThis.setTimeout(() => {
        if (work.next?.timer !== timer) return;
        work.next = null;
        if (work.isCurrent()) schedule(reason);
      }, Math.ceil(delay));
      (timer as { unref?: () => void }).unref?.();
      work.next = { timer, demand: reason };
    }
  }

  return {
    requestRead: () => schedule("read"),
    requestRepair: () => schedule("repair"),
    awaitBootstrap: () => schedule("repair", BOOTSTRAP_GRACE_MS),
    // Full states have no request id. When a later read was sent before
    // the first returned, a single reply can only settle one of them.
    receiveFullState(outcome: "applied" | "discarded") {
      if (!active?.isCurrent()) return;
      if (active.unanswered) active.unanswered--;
      if (outcome === "discarded") return;
      active.suppressedByShare = false;
      if (!active.next || (active.next.demand !== "read" && !active.unanswered))
        cancel();
    },
    deferUntilShareSettles() {
      currentWork().suppressedByShare = true;
    },
    onShareSettled(missedBootstrap: boolean) {
      const suppressed = active?.isCurrent() && active.suppressedByShare;
      if (active) active.suppressedByShare = false;
      if (missedBootstrap || suppressed) schedule("read");
    },
    cancel,
  };
}
