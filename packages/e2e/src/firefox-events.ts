import { once } from "node:events";
import WebSocket from "ws";
import { bounded } from "../../../bench/spike/runtime.mjs";
import type { Run } from "./run.js";

type Header = { name: string; value: { value: string } };
type Event = {
  method: string;
  params: {
    request?: { url: string; request: string };
    response?: { headers: Header[]; status: number };
    type?: string;
    level?: string;
  };
};

// Reduce an event before it can enter a diagnostic. Never store URLs, payloads,
// exception strings, console arguments, cookie values or response headers.
export class FirefoxEvents {
  readonly records: string[] = [];
  readonly console: ("javascript-error" | "console-error" | "console")[] = [];
  private pending = new Map<string, string>();
  private invalid = false;
  private seen = new Set<string>();

  record({ method, params }: Event, marker: string) {
    if (method === "log.entryAdded") {
      this.console.push(
        params.type === "javascript"
          ? "javascript-error"
          : params.level === "error"
            ? "console-error"
            : "console",
      );
      return;
    }
    if (!params.request) return;
    const { url, request } = params.request;
    const address = URL.parse(url);
    if (!address) {
      this.invalid = true;
      return;
    }
    const marked = params.response?.headers.some(
      (h) =>
        h.name.toLowerCase() === "x-e2e-fixture" && h.value.value === marker,
    );
    if (!/(^|\.)bilibili\.com\.?$/i.test(address.hostname)) {
      // An unrelated background request may be refused by the proxy.
      // A successful remote HTTP response must never be accepted.
      if (
        method === "network.responseCompleted" &&
        /^https?:$/.test(address.protocol) &&
        !["127.0.0.1", "localhost"].includes(address.hostname) &&
        (params.response?.status !== 403 || !marked)
      )
        this.invalid = true;
      return;
    }
    const host = address.hostname;
    if (
      address.protocol !== "https:" ||
      address.port ||
      !["www.bilibili.com", "api.bilibili.com"].includes(host)
    )
      this.invalid = true;
    if (method === "network.beforeRequestSent") {
      if (this.pending.has(request)) this.invalid = true;
      this.pending.set(request, host);
      this.records.push("request");
    } else if (method === "network.responseCompleted") {
      const response = params.response;
      if (this.pending.get(request) !== host || !marked) this.invalid = true;
      this.pending.delete(request);
      if (response?.status === 200) this.seen.add(host);
      this.records.push(
        host === "www.bilibili.com" ? "fixture-page" : "fixture-api",
      );
    } else if (method === "network.fetchError") {
      this.invalid = true;
      this.records.push("fetch-error");
    }
  }

  ready() {
    if (this.invalid) throw Error("Firefox fixture provenance invalid");
    return (
      this.pending.size === 0 &&
      this.seen.has("www.bilibili.com") &&
      this.seen.has("api.bilibili.com")
    );
  }

  verify() {
    if (!this.ready()) throw Error("Firefox fixture provenance incomplete");
  }
}

export async function observeFirefox(
  run: Run,
  endpoint: string,
  marker: string,
  events: FirefoxEvents,
) {
  const url = new URL(endpoint);
  if (
    url.protocol !== "ws:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !url.port
  )
    throw Error("Expected loopback BiDi");
  const socket = new WebSocket(url, { handshakeTimeout: 5000 });
  let failed = false;
  socket.on("error", () => {
    failed = true;
  });
  async function close() {
    const connected = socket.readyState === WebSocket.OPEN;
    if (socket.readyState !== WebSocket.CLOSED) {
      const closed = once(socket, "close");
      socket.close();
      try {
        await bounded(closed, "BiDi close", 3000);
      } finally {
        socket.terminate();
      }
    }
    if (failed || !connected) throw Error("Firefox BiDi disconnected");
  }
  let closing: Promise<void> | undefined;
  const stop = () => (closing ??= close());
  run.defer(stop);
  await once(socket, "open");
  await bounded(
    new Promise<void>((resolve, reject) => {
      socket.on("message", (raw) => {
        try {
          const event = JSON.parse(raw.toString());
          if (event.type === "event") events.record(event, marker);
          else if (event.id === 1 && event.type === "success") resolve();
          else throw Error("Unexpected BiDi response");
        } catch {
          failed = true;
          reject(Error("Invalid Firefox event"));
        }
      });
      socket.send(
        JSON.stringify({
          id: 1,
          method: "session.subscribe",
          params: {
            events: [
              "log.entryAdded",
              "network.beforeRequestSent",
              "network.responseCompleted",
              "network.fetchError",
            ],
          },
        }),
      );
    }),
    "BiDi subscribe",
    5000,
  );
  return async () => {
    await stop();
    events.verify();
  };
}
