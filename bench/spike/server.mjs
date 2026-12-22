import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:tls";
import { connect } from "node:net";
import { join } from "node:path";
import { WebSocket } from "ws";

import {
  createSyncServer,
  getDefaultSecurityConfig,
  getDefaultPersistenceConfig,
} from "../../server/src/app.ts";
import { command, listen } from "./runtime.mjs";

// Only the browser child sees this HOME. Neither NSS nor OpenSSL writes
// to the developer's trust store.
export function certificates(dir) {
  const openssl = (...args) => command("openssl", args, { cwd: dir });
  openssl(
    "req",
    "-new",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Local M0 CA",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  );
  openssl(
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-subj",
    "/CN=loopback",
    "-keyout",
    "leaf.key",
    "-out",
    "leaf.csr",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  );
  openssl(
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-copy_extensions",
    "copy",
    "-days",
    "1",
    "-out",
    "leaf.pem",
  );
  return {
    key: readFileSync(join(dir, "leaf.key")),
    cert: readFileSync(join(dir, "leaf.pem")),
    ca: join(dir, "ca.pem"),
  };
}

export function browserHome(home, ca) {
  const db = join(home, ".local/share/pki/nssdb");
  mkdirSync(db, { recursive: true });
  if (ca) {
    command("certutil", ["-N", "-d", "sql:" + db, "--empty-password"]);
    command("certutil", [
      "-A",
      "-d",
      "sql:" + db,
      "-t",
      "C,,",
      "-n",
      "m0",
      "-i",
      ca,
    ]);
  }
  return {
    HOME: home,
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    DISPLAY: process.env.DISPLAY,
    XAUTHORITY: process.env.XAUTHORITY,
  };
}

async function tlsEndpoint(keys, port, clean) {
  const sockets = new Set();
  const proxy = createServer({ key: keys.key, cert: keys.cert }, (socket) => {
    const backend = connect(port, "127.0.0.1");
    for (const s of [backend, socket]) {
      sockets.add(s);
      s.on("error", () => s.destroy());
      s.once("close", () => {
        sockets.delete(s);
        backend.destroy();
        socket.destroy();
      });
    }
    socket.pipe(backend).pipe(socket);
  });
  proxy.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const proxyPort = await listen(proxy, clean);
  clean.push(() => {
    for (const s of sockets) s.destroy();
  });
  return "wss://127.0.0.1:" + proxyPort;
}

export async function startServer(
  keys,
  origins,
  clean,
  now,
  onEvent,
  registerSecret,
) {
  const password = randomUUID();
  const server = await createSyncServer(
    { ...getDefaultSecurityConfig(), allowedOrigins: [...new Set(origins)] },
    getDefaultPersistenceConfig(),
    {
      now,
      logEvent: onEvent ?? (() => {}),
      serviceVersion: "0.0.0-m0",
      adminConfig: {
        username: "spike",
        passwordHash:
          "sha256:" + createHash("sha256").update(password).digest("hex"),
        sessionSecret: randomUUID(),
        sessionTtlMs: 300000,
        role: "admin",
        sessionStoreProvider: "memory",
        eventStoreProvider: "memory",
        auditStoreProvider: "memory",
      },
    },
  );
  clean.push(() => server.close());
  const port = await listen(server.httpServer);
  const wsUrl = "ws://127.0.0.1:" + port;
  const url = keys ? await tlsEndpoint(keys, port, clean) : wsUrl;
  const rejected = new WebSocket(url, {
    origin: "https://example.invalid",
    ca: keys ? readFileSync(keys.ca) : undefined,
    handshakeTimeout: 5000,
  });
  const status = await new Promise((resolve, reject) => {
    rejected.once("error", reject);
    rejected.once("unexpected-response", (_, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    rejected.once("open", () => {
      rejected.close();
      resolve(101);
    });
  });
  assert.equal(status, 403, "unexpected Origin accepted");
  const headers = { Origin: origins[0], "Content-Type": "application/json" };
  const api = async (path, options = {}, status = 200) => {
    const res = await fetch("http://127.0.0.1:" + port + "/api/admin/" + path, {
      headers,
      signal: AbortSignal.timeout(3000),
      ...options,
    });
    assert.equal(res.status, status, path.split("/")[0] + " response");
    return (await res.json()).data;
  };
  const { token } = await api("auth/login", {
    method: "POST",
    body: JSON.stringify({ username: "spike", password }),
  });
  registerSecret?.(password);
  registerSecret?.(token);
  const traffic = [];
  const peers = new Set();
  server.httpServer.prependListener("request", (req) => {
    if (req.url === "/" || req.url === "/api/connection-check")
      traffic.push({ step: req.url, host: req.headers.host });
  });
  server.httpServer.prependListener("upgrade", (req, socket) => {
    peers.add(socket);
    const entry = {
      step: origins.includes(req.headers.origin) ? "upgrade" : "unknown",
      host: req.headers.host,
      closed: false,
    };
    traffic.push(entry);
    socket.once("close", () => {
      peers.delete(socket);
      entry.closed = true;
    });
  });
  return {
    url,
    wsUrl,
    get trace() {
      return traffic.map((event) => event.step);
    },
    // The TLS proxy preserves Host, including its distinct loopback port.
    // Check each probe and upgrade, and the lifetime of that exact socket.
    matchesHandshakes(...expected) {
      const steps = ["/api/connection-check", "/", "upgrade"];
      return (
        traffic.length === expected.length * steps.length &&
        expected.every(({ url, closed = false }, i) => {
          const host = new URL(url).host;
          return steps.every((step, j) => {
            const event = traffic[i * steps.length + j];
            return (
              event.host === host &&
              event.step === step &&
              (step !== "upgrade" || event.closed === closed)
            );
          });
        })
      );
    },
    holdLastClient() {
      assert.equal(peers.size, 2);
      const socket = Array.from(peers).at(-1);
      socket.pause();
      return () => socket.resume();
    },
    holdOwnerUpdates() {
      // Keep one snapshot observable through the late join. Do not stall the joining connection.
      assert.equal(peers.size, 1);
      const [socket] = peers;
      socket.pause();
      return () => socket.resume();
    },
    async updates() {
      const metrics = await fetch("http://127.0.0.1:" + port + "/metrics", {
        signal: AbortSignal.timeout(3000),
      });
      assert.ok(metrics.ok);
      const match = (await metrics.text()).match(
        /bili_syncplay_message_handler_duration_seconds_count\{message_type="playback:update"\} (\d+)/,
      );
      assert.ok(match, "playback handler did not run");
      return Number(match[1]);
    },
    async inspect(code) {
      for (const path of ["rooms", "rooms/" + code]) {
        for (const authorization of [null, "Bearer invalid"]) {
          await api(
            path,
            {
              headers: authorization
                ? { ...headers, Authorization: authorization }
                : headers,
            },
            401,
          );
        }
      }
      const authorized = {
        headers: { ...headers, Authorization: "Bearer " + token },
      };
      const list = await api("rooms", authorized);
      assert.ok(list.items.some((r) => r.roomCode === code));
      return async () => {
        const detail = await api("rooms/" + code, authorized);
        assert.equal(detail.room.roomCode, code);
        return detail;
      };
    },
  };
}
