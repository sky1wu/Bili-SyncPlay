import { isBareMozExtensionOrigin } from "../../../server/src/origin.js";
import { createServer } from "node:http";
import { certificates, startServer } from "../../../bench/spike/server.mjs";
import { listen, dispose } from "../../../bench/spike/runtime.mjs";
import type { Run } from "./run.js";

type Close = () => Promise<void>;
function onceClose(stack: Close[]): Close {
  let result: Promise<void> | undefined;
  return () => (result ??= dispose(stack));
}

export async function prepareServer(
  run: Run,
  tls = false,
  registerSecret?: (value: string) => void,
  now?: () => number,
) {
  const sink: Close[] = [],
    backend: Close[] = [];
  const closeBootstrapSink = onceClose(sink);
  const closeBackend = onceClose(backend);
  let closing: Promise<void> | undefined;
  let starting: Promise<Awaited<ReturnType<typeof startServer>>> | undefined;
  const close = () =>
    (closing ??= (async () => {
      await starting?.catch(() => undefined);
      await dispose([closeBootstrapSink, closeBackend]);
    })());
  run.defer(close);
  let requests = 0;
  const clients = new Set<string>();
  const server = createServer((req, res) => {
    requests++;
    if (req.headers.origin && clients.has(req.headers.origin))
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    res.writeHead(503).end();
  });
  const port = await listen(server, sink);
  const bootstrap = "ws://127.0.0.1:" + port + "/";
  const keys = tls ? certificates(run.runtime) : null;
  const events: string[] = [];
  return {
    bootstrap,
    ca: keys?.ca,
    closeBootstrapSink,
    close,
    events,
    get unexpectedRequests() {
      return requests;
    },
    async start(origins: string[]) {
      if (closing || starting) throw Error("Invalid server lifecycle");
      if (
        !origins.length ||
        !(
          origins.every((origin) =>
            /^chrome-extension:\/\/[a-p]{32}$/.test(origin),
          ) || origins.every(isBareMozExtensionOrigin)
        )
      )
        throw Error("Expected exact extension origins");
      const event = (label = "") => {
        if (/^[a-z_]+$/.test(label) && events.length < 500) events.push(label);
      };
      origins.forEach((origin) => clients.add(origin));
      starting = startServer(
        keys,
        origins,
        backend,
        now,
        event,
        registerSecret,
      );
      return await starting;
    },
  };
}
