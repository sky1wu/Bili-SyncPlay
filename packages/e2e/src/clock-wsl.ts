// Native Node entry in WSL. Only the compiled server from this checkout runs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import {
  driftingClock,
  duration,
  offset,
} from "../../../bench/spike/clock.mjs";
import { listen } from "../../../bench/spike/runtime.mjs";
import type { SyncServer } from "../../../server/src/app.js";

assert.ok(
  process.platform === "linux" && process.env.WSL_DISTRO_NAME === "Ubuntu",
);
const entry = new URL("../../../server/dist/app.js", import.meta.url);
const {
  createSyncServer,
  getDefaultSecurityConfig,
}: typeof import("../../../server/src/app.js") = await import(entry.href);
const token = randomUUID();
const clock = driftingClock();
let previous = 0,
  reads = 0,
  reversed = false;
function now() {
  const value = clock.now();
  if (value < previous) reversed = true;
  reads++;
  previous = value;
  return value;
}

// EOF closes the server even when the Windows harness exits unexpectedly.
const input = createInterface({ input: process.stdin });
const watchdog = setTimeout(() => process.exit(2), 150000);
let server: SyncServer | undefined;
let start: number | undefined;
try {
  for await (const line of input) {
    if (!server) {
      const origins: unknown = JSON.parse(line);
      assert.ok(
        Array.isArray(origins) &&
          origins.length === 2 &&
          origins.every(
            (o) =>
              typeof o === "string" &&
              /^chrome-extension:\/\/[a-p]{32}$/.test(o),
          ),
      );
      server = await createSyncServer(
        {
          ...getDefaultSecurityConfig(),
          allowedOrigins: [...new Set<string>(origins)],
        },
        undefined,
        { now, logEvent: () => {}, serviceVersion: "e2e-clock" },
      );
      server.httpServer.prependListener("request", (req, res) => {
        if (req.url === "/healthz") res.setHeader("X-E2E-Instance", token);
      });
      const port = await listen(server.httpServer);
      console.log(
        JSON.stringify({ port, token, pid: process.pid, offset, duration }),
      );
    } else if (line === "begin" && start === undefined) {
      start = performance.now();
      clock.begin(start);
      console.log(JSON.stringify({ phase: "drifting", now: now() }));
    } else if (line === "finish" && start !== undefined) {
      const elapsed = performance.now() - start;
      assert.ok(elapsed >= duration);
      console.log(
        JSON.stringify({
          phase: "complete",
          elapsed,
          now: now(),
          reads,
          reversed,
        }),
      );
      break;
    } else throw Error("Invalid clock command");
  }
} finally {
  input.close();
  if (server) assert.deepEqual(await server.close(), []);
  clearTimeout(watchdog);
  process.stdin.unref();
}
