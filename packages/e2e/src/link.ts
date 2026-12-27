import { createServer, request } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { listen, dispose } from "../../../bench/spike/runtime.mjs";
import { createSchedule } from "../../../bench/lib/weak-link.mjs";
import type { Run } from "./run.js";

export type Packet = {
  connection: number;
  at: number;
  sent: number;
  up: boolean;
  type: string;
  id?: string;
  intent?: string;
  seq?: number;
  actor?: string;
  position?: number;
  rate?: number;
  state?: string;
  age?: number;
  relay?: number;
  serverTime?: number;
  code?: string;
  members?: number;
  name?: string;
  sharer?: string | null;
};

export function isPlaybackFrame(packet: Packet) {
  return (
    packet.type === "room:state" || packet.type === "room:playback-updated"
  );
}

// An endpoint per profile lets HTTP probes and WS retries follow the same fault.
// Never retain an invite, member token or a raw payload in the trace.
export async function link(run: Run, backend: string, origin: string) {
  const stack: (() => Promise<void>)[] = [];
  run.defer(() => dispose(stack));
  const packets: Packet[] = [];
  const sockets = new Set<WebSocket>();
  const timers = new Set<NodeJS.Timeout>();
  let schedule: ReturnType<typeof createSchedule> | undefined;
  let since = 0;
  let uplink: Array<() => void> | undefined;
  const state = {
    backend,
    offline: false,
    attempts: 0,
    connections: 0,
    packets,
    delay(policy?: string | number | ((at: number) => number)) {
      since = performance.now();
      if (typeof policy === "string") schedule = createSchedule(policy);
      else if (policy === undefined) schedule = undefined;
      else
        schedule = (at, _elapsed, affected) => {
          if (!affected) return at;
          return at + (typeof policy === "number" ? policy : policy(at));
        };
    },
    holdUplink() {
      uplink = [];
      return () => {
        const queue = uplink;
        uplink = undefined;
        for (const deliver of queue ?? []) deliver();
      };
    },
    drop() {
      for (const ws of sockets) ws.terminate();
    },
    closes: [] as { code: number; maintenance: boolean }[],
  };
  const server = createServer((req, res) => {
    if (
      req.headers.origin !== origin ||
      !["/", "/api/connection-check"].includes(req.url ?? "")
    ) {
      res.writeHead(403).end();
      return;
    }
    if (state.offline) {
      state.attempts++;
      res.destroy();
      return;
    }
    const out = request(
      state.backend.replace("ws:", "http:") + req.url,
      { headers: req.headers, method: req.method, timeout: 4000 },
      (r) => {
        res.writeHead(r.statusCode ?? 500, r.headers);
        r.pipe(res);
      },
    );
    out.on("error", () => res.destroy());
    out.on("timeout", () => out.destroy());
    req.pipe(out);
  });
  const port = await listen(server, stack);
  const wss = new WebSocketServer({ server });
  stack.push(async () => {
    for (const timer of timers) clearTimeout(timer);
    state.drop();
    wss.close();
  });
  wss.on("connection", (browser, req) => {
    if (state.offline || req.headers.origin !== origin) {
      state.attempts++;
      browser.terminate();
      return;
    }
    const id = ++state.connections;
    const upstream = new WebSocket(state.backend, {
      origin,
      handshakeTimeout: 4000,
    });
    browser.pause();
    upstream.once("open", () => browser.resume());
    for (const [from, to, up] of [
      [browser, upstream, true],
      [upstream, browser, false],
    ] as const) {
      sockets.add(from);
      from.on("error", () => from.terminate());
      from.once("close", (code, reason) => {
        sockets.delete(from);
        if (!up)
          state.closes.push({
            code,
            maintenance:
              code === 1001 && reason.toString() === "server_shutting_down",
          });
        if (
          to.readyState === WebSocket.OPEN &&
          (code === 1000 || code === 1001 || code >= 3000)
        )
          to.close(code, reason);
        else if (to.readyState !== WebSocket.CLOSED) to.terminate();
      });
      const pending: { due: number; deliver: () => void }[] = [];
      // One timer per direction. Equal deadlines and returning to normal
      // must not let a new frame overtake the blocked head of the queue.
      const flush = () => {
        while (pending.length) {
          const ms = Math.ceil(pending[0].due - performance.now());
          if (ms > 0) {
            const timer = setTimeout(() => {
              timers.delete(timer);
              flush();
            }, ms);
            timers.add(timer);
            return;
          }
          pending.shift()!.deliver();
        }
      };
      from.on("message", (data) => {
        const { type, payload: p } = JSON.parse(data.toString());
        const v = p?.playback;
        const at = performance.now();
        const entry: Packet = {
          connection: id,
          at,
          sent: 0,
          up,
          type,
          id: p?.memberId,
          intent: v?.syncIntent,
          seq: v?.seq,
          actor: v?.actorId,
          position: v?.currentTime,
          rate: v?.playbackRate,
          state: v?.playState,
          serverTime: v?.serverTime,
          age: p?.playbackAgeMs,
          relay: p?.relayElapsedMs,
          code: p?.code,
          members: p?.members?.length,
          name: p?.members?.find(
            (m: { id: string }) => m.id === p.sharedVideo?.sharedByMemberId,
          )?.name,
          sharer: p?.sharedVideo?.sharedByMemberId,
        };
        packets.push(entry);
        const deliver = () => {
          if (to.readyState !== WebSocket.OPEN) return;
          entry.sent = performance.now();
          to.send(data, { binary: false });
        };
        if (up && uplink) {
          uplink.push(deliver);
          return;
        }
        const due =
          !up && schedule
            ? schedule(at, at - since, !!v, v?.playState === "playing")
            : at;
        pending.push({ due, deliver });
        if (pending.length === 1) flush();
      });
    }
  });
  return Object.assign(state, { url: "ws://127.0.0.1:" + port });
}
