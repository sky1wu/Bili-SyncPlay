import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { listen, dispose } from "../../../bench/spike/runtime.mjs";
import type { Run } from "./run.js";
import { markup, videos } from "./site.js";

const www = "www.bilibili.com";
const api = "api.bilibili.com";

// WSL sees only the disposable run as cwd. The NSS database is always explicit.
const setup = [
  "set -eu; umask 077",
  "certutil=$1",
  "openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=Local-E2E -keyout ca.key -out ca.pem -addext basicConstraints=critical,CA:TRUE",
  "openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj /CN=Local-fixture -keyout site.key -out site.csr",
  "openssl x509 -req -days 1 -in site.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out site.pem -extfile <(echo 'subjectAltName=DNS:www.bilibili.com,DNS:api.bilibili.com')",
  "for profile in firefox-owner/profile firefox-member/profile; do",
  '  test -d "$profile"; test ! -L "$profile"; test ! -e "$profile/cert9.db"',
  '  "$certutil" -N -d "sql:$profile" --empty-password',
  '  "$certutil" -A -d "sql:$profile" -t C,, -n local-fixture -i ca.pem',
  "done",
].join("\n");

export async function firefoxCertificates(run: Run) {
  const tool = process.env.E2E_WSL_CERTUTIL || "/usr/bin/certutil";
  assert.ok(tool.startsWith("/") && tool.endsWith("/certutil"));
  await promisify(execFile)(
    "C:\\Windows\\System32\\wsl.exe",
    ["-d", "Ubuntu", "--exec", "/bin/bash", "-c", setup, "firefox-ca", tool],
    { cwd: run.runtime, windowsHide: true, timeout: 20000 },
  );
  return {
    key: await readFile(join(run.runtime, "site.key")),
    cert: await readFile(join(run.runtime, "site.pem")),
  };
}

export function firefoxPrefs(port: number) {
  return {
    "network.proxy.type": 1,
    "network.proxy.no_proxies_on": "localhost, 127.0.0.1",
    "network.proxy.http": "127.0.0.1",
    "network.proxy.http_port": port,
    "network.proxy.ssl": "127.0.0.1",
    "network.proxy.ssl_port": port,
    "network.proxy.failover_direct": false,
    "network.trr.mode": 5,
    "network.dns.disablePrefetch": true,
    "network.dns.localDomains": www + "," + api,
    "network.captive-portal-service.enabled": false,
    "network.connectivity-service.enabled": false,
    "network.http.http3.enable": false,
    "security.enterprise_roots.enabled": false,
    "security.certerrors.mitm.auto_enable_enterprise_roots": false,
    "app.update.auto": false,
  };
}

export function fixtureTarget(authority: string) {
  return authority === www + ":443" || authority === api + ":443";
}

// No upstream connections. Each profile gets its own CONNECT listener and
// response marker so a cache, a public response or the other proxy cannot pass.
export async function firefoxSite(
  run: Run,
  keys: { key: Buffer; cert: Buffer },
  clip: string,
) {
  const marker = randomUUID();
  const video = videos[0];
  const html = markup(video, clip);
  const hits = { video: 0, api: 0, blocked: 0 };
  const sockets = new Set<Socket>();
  const tls = createHttpsServer(keys, (req, res) => {
    res.setHeader("X-E2E-Fixture", marker);
    res.setHeader("Cache-Control", "no-store");
    if (
      req.method === "GET" &&
      req.headers.host === www &&
      req.url === new URL(video.url).pathname
    ) {
      hits.video++;
      res
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(html);
    } else if (
      req.method === "GET" &&
      req.headers.host === api &&
      req.url?.split("?")[0] === "/x/web-interface/nav"
    ) {
      hits.api++;
      res
        .writeHead(200, {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "https://" + www,
          "Access-Control-Allow-Credentials": "true",
        })
        .end(JSON.stringify({ code: -101, data: { isLogin: false } }));
    } else res.writeHead(404).end();
  });
  const proxy = createServer((_req, res) =>
    res.writeHead(403, { "X-E2E-Fixture": marker }).end(),
  );
  proxy.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  proxy.on("connect", (req, socket, head) => {
    if (!fixtureTarget(req.url ?? "")) {
      hits.blocked++;
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nX-E2E-Fixture: " +
          marker +
          "\r\nConnection: close\r\n\r\n",
      );
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    tls.emit("connection", socket);
  });
  const clean: (() => Promise<void>)[] = [];
  run.defer(async () => {
    for (const socket of sockets) socket.destroy();
    await dispose(clean);
  });
  const port = await listen(proxy, clean);
  return { port, marker, hits };
}
