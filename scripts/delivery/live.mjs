// Read the running server's configuration under its own uid. Only the build
// and connection samples leave this process, never its metrics credential.
import { readFile, readlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [, , proc, port, metricsPort] = process.argv;
const cwd = await readlink(resolve(proc, "cwd"));
const args = (await readFile(resolve(proc, "cmdline"), "utf8")).split("\0");
const entry = args.slice(1).find((arg) => basename(arg) === "index.js");
if (!entry) throw new Error("Missing Node server entry point");
const config = resolve(cwd, dirname(entry), "config/runtime-config.js");
const { loadRuntimeConfig } = await import(pathToFileURL(config).href);
const env = Object.create(null);
for (const row of (await readFile(resolve(proc, "environ"), "utf8")).split(
  "\0",
)) {
  const i = row.indexOf("=");
  if (i > 0) env[row.slice(0, i)] = row.slice(i + 1);
}
const runtime = await loadRuntimeConfig(env, { cwd });
if (
  runtime.port !== Number(port) ||
  (runtime.metricsPort ?? runtime.port) !== Number(metricsPort)
) {
  throw new Error("Unexpected service ports");
}

async function local(path, target, token) {
  const response = await fetch("http://127.0.0.1:" + target + "/" + path, {
    headers: token ? { Authorization: "Bearer " + token } : {},
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
  if (response.status !== 200) throw new Error("Endpoint unavailable");
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 4_000_000) throw new Error("Response too large");
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString("utf8");
}

for (const [path, expected] of [
  ["healthz", "healthy"],
  ["readyz", "ready"],
]) {
  const body = JSON.parse(await local(path, port));
  if (body.ok !== true || body.data?.status !== expected) {
    throw new Error("Unhealthy service");
  }
}
const metrics = await local(
  "metrics",
  metricsPort,
  runtime.securityConfig.metricsToken,
);
for (const line of metrics.split("\n")) {
  if (/^bili_syncplay_(build_info|connections)\b/.test(line)) console.log(line);
}
