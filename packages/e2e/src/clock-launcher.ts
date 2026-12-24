import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { bounded, until } from "../../../bench/spike/runtime.mjs";
import { duration, offset } from "../../../bench/spike/clock.mjs";
import { workspace, type Run } from "./run.js";

// Fixed entry and argv. The Windows checkout is also the Linux working directory.
// No caller-controlled paths, URLs or shell fragments enter this script.
const launch = [
  "set -e",
  'if ! command -v node >/dev/null; then source "$HOME/.nvm/nvm.sh" --no-use; nvm use --silent 22; fi',
  "exec node packages/e2e/src/clock-wsl.ts",
].join("\n");

export async function launchClockServer(run: Run, origins: string[]) {
  if (process.platform !== "win32") throw Error("Windows required");
  const child = spawn(
    "C:\\Windows\\System32\\wsl.exe",
    ["-d", "Ubuntu", "--exec", "/bin/bash", "-c", launch],
    { cwd: workspace, stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  );
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let failed = false;
  const fail = () => {
    failed = true;
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  const exited = new Promise<number | null>((resolve) =>
    child.once("close", resolve),
  );
  run.defer(async () => {
    child.stdin.end();
    try {
      const code = await bounded(exited, "WSL exit", 12000);
      assert.ok(!failed && code === 0, "WSL server shutdown failed");
    } catch (error) {
      child.kill();
      throw error;
    }
  });
  async function request(command: string) {
    child.stdin.write(command + "\n");
    const line = await bounded(lines.next(), "WSL response", 15000);
    assert.ok(!failed && !line.done, "WSL server ended early");
    return JSON.parse(line.value);
  }
  const ready = await request(JSON.stringify(origins));
  assert.ok(
    Number.isInteger(ready.port) &&
      ready.port > 0 &&
      ready.port <= 65535 &&
      typeof ready.token === "string" &&
      ready.duration === duration &&
      ready.offset === offset,
  );
  const host = "127.0.0.1:" + ready.port;
  await until(async () => {
    try {
      const res = await fetch("http://" + host + "/healthz", {
        signal: AbortSignal.timeout(1000),
        redirect: "error",
      });
      await res.body?.cancel();
      return res.ok && res.headers.get("X-E2E-Instance") === ready.token;
    } catch {
      return false;
    }
  }, "WSL localhost forwarding");
  return {
    url: "ws://" + host,
    pid: ready.pid,
    async begin() {
      const value = await request("begin");
      assert.equal(value.phase, "drifting");
      return value.now;
    },
    async finish() {
      const value = await request("finish");
      assert.equal(value.phase, "complete");
      return value;
    },
  };
}
