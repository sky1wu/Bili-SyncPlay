import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, dirname, basename } from "node:path";
import { parseArgs } from "node:util";
import { buildIsolatedExtension } from "../lib/playback-browser.mjs";
import { startEphemeralRedis } from "../lib/redis-harness.ts";
import { client, launch } from "./browser.mjs";
import { driftingClock } from "./clock.mjs";
import { journey } from "./journey.mjs";
import { certificates, startServer } from "./server.mjs";
import { command, dispose, listen } from "./runtime.mjs";

const { values } = parseArgs({
  options: Object.fromEntries(
    ["headed", "blank", "audible", "clock"].map((name) => [
      name,
      { type: "boolean" },
    ]),
  ),
});
const { headed = false, blank, audible = false } = values;
assert.ok(
  [blank, audible, values.clock].filter(Boolean).length <= 1,
  "Select only one scenario",
);
const started = performance.now();
const usage = process.cpuUsage();
const elapsed = () => Math.round(performance.now() - started);
const root = resolve(".tmp");
await mkdir(root, { recursive: true });
const dir = await mkdtemp(resolve(root, "m0-"));
const clean = [],
  back = [];
const report = { mode: headed ? "headed" : "headless", node: process.version };
try {
  const { context } = await launch(dir + "/blank", null, null, headed, clean);
  report.browser = context.browser().version();
  assert.equal(context.pages()[0].url(), "about:blank");
  await clean.pop()();
  report.blankMs = elapsed();
  if (!blank) await runPair();
} finally {
  try {
    await dispose([...back, ...clean]);
  } finally {
    assert.ok(dirname(dir) === root && basename(dir).startsWith("m0-"));
    await rm(dir, { recursive: true, force: true });
  }
}
const cpu = process.cpuUsage(usage);
Object.assign(report, {
  elapsedMs: elapsed(),
  runnerCpuMs: Math.round((cpu.user + cpu.system) / 1000),
  runnerPeakRssKiB: process.resourceUsage().maxRSS,
});
const output = JSON.stringify(report, null, 2);
console.log(output);
console.error("Report bytes:", Buffer.byteLength(output));

async function runPair() {
  // Probe only our own disposable instance, never a configured Redis.
  const redis = await startEphemeralRedis();
  assert.equal(redis.mode, "ephemeral");
  try {
    report.redis = command("redis-server", ["--version"]);
    report.redisCli = command("redis-cli", ["--version"]);
    const cli = (...args) =>
      command("redis-cli", ["-u", redis.redisUrl, ...args]);
    assert.equal(cli("ping"), "PONG");
    assert.equal(cli("config", "get", "save"), "save");
    assert.equal(cli("config", "get", "appendonly"), "appendonly\nno");
  } finally {
    await redis.cleanup();
  }

  const keys = certificates(dir);
  let unexpected = 0;
  const sink = createServer((req, res) => {
    unexpected++;
    res.writeHead(503).end();
  });
  const initial = "ws://127.0.0.1:" + (await listen(sink, clean)) + "/";
  const dist = await buildIsolatedExtension(dir, initial);
  const json = async (path) => JSON.parse(await readFile(path, "utf8"));
  const manifest = await json(dist + "/manifest.json");
  assert.equal(manifest.version, (await json("package.json")).version);
  assert.equal(manifest.background.service_worker, "background.js");
  const clock = values.clock ? driftingClock() : null;
  command("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=160x90:rate=8",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    clock ? "60" : "40",
    "-c:v",
    "libvpx",
    "-g",
    "8",
    "-c:a",
    "libopus",
    "-b:a",
    "12k",
    dir + "/sample.webm",
  ]);
  const clip = await readFile(dir + "/sample.webm", "base64");
  const a = await client(dir + "/a", dist, keys.ca, headed, clean, initial);
  const b = await client(dir + "/b", dist, keys.ca, headed, clean, initial);
  report.sameOrigin = a.origin === b.origin;
  const server = await startServer(
    keys,
    [a.origin, b.origin],
    back,
    clock?.now,
  );
  const tls = server.url.replace("wss:", "https:");
  await assert.rejects(contextWithoutCA(tls), /ERR_CERT_AUTHORITY_INVALID/);
  const mismatch = await a.context.newPage();
  await assert.rejects(
    mismatch.goto(tls.replace("127.0.0.1", "localhost")),
    /ERR_CERT_COMMON_NAME_INVALID/,
  );
  await mismatch.close();
  assert.equal(unexpected, 0, "unexpected bootstrap connection");
  report.pairMs = elapsed();
  report.probe = await journey({
    a,
    b,
    server,
    clip,
    initial,
    dist,
    audible,
    clock,
  });
  assert.equal(unexpected, 0, "unexpected connection to the default address");
}
async function contextWithoutCA(tls) {
  const temp = [];
  try {
    const { context } = await launch(
      dir + "/untrusted",
      null,
      null,
      headed,
      temp,
    );
    await context.pages()[0].goto(tls);
  } finally {
    await dispose(temp);
  }
}
