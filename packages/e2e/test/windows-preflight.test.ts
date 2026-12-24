import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { preflight } from "../src/windows-preflight.js";

const users = "S-1-5-32-545";
const ready = {
  dedicatedLocalUser: true,
  groups: [users, "S-1-5-11", "S-1-16-8192", "S-1-5-5-0-123"],
  isolatedDirectory: true,
  emptyDirectory: true,
  browsersInstalled: true,
  noBrowserProcesses: true,
};

function check(facts: unknown) {
  return preflight("win32", "x64", ["Path"], () => facts);
}

test("requires positive evidence for every Windows host check", () => {
  assert.deepEqual(check(ready), []);
  for (const name of Object.keys(ready)) {
    if (name === "groups") continue;
    for (const value of [undefined, false, "true", 1]) {
      assert.deepEqual(check({ ...ready, [name]: value }), [name]);
    }
  }
  assert.deepEqual(
    check({ ...ready, emptyDirectory: false, noBrowserProcesses: false }),
    ["emptyDirectory", "noBrowserProcesses"],
  );
});

test("rejects missing, malformed and administrator memberships even with Users present", () => {
  for (const groups of [
    undefined,
    [],
    [users, null],
    [users, ""],
    [users, "S-1-5-32-544"],
    [users, "S-1-5-32-551"],
    [users, "S-1-5-21-1-2-3-1003"],
    [users, "S-1-5-114"],
    ["S-1-5-11"],
  ]) {
    assert.deepEqual(check({ ...ready, groups }), ["nonAdmin"]);
  }
});

test("rejects non-Windows hosts, Actions jobs and credentials before probing", () => {
  let called = false;
  const inspect = () => {
    called = true;
    return ready;
  };
  assert.deepEqual(preflight("linux", "x64", [], inspect), ["windowsX64"]);
  assert.deepEqual(preflight("win32", "arm64", [], inspect), ["windowsX64"]);
  for (const key of [
    "GITHUB_EVENT_NAME",
    "RUNNER_OS",
    "actions_ID_TOKEN_REQUEST_URL",
    "GH_HOST",
    "SSH_AUTH_SOCK",
    "BILI_SESSION",
    "bilibili_cookie",
    "Redis_URL",
    "DEPLOY_PASSWORD",
    "NPM_TOKEN",
    "API_KEY",
    "APP_SECRET",
    "PRIVATE_KEY",
  ]) {
    assert.deepEqual(preflight("win32", "x64", [key], inspect), [
      "cleanEnvironment",
    ]);
  }
  assert.equal(called, false);
});

test("host probe errors and untrusted fields are never echoed", () => {
  assert.deepEqual(check(null), ["hostProbe"]);
  assert.deepEqual(check({ sensitive: "do not log" }), ["dedicatedLocalUser"]);
  assert.deepEqual(
    preflight("win32", "x64", [], () => {
      throw Error("do not log");
    }),
    ["hostProbe"],
  );
});

test("the standalone Node entry fails closed without dependencies", () => {
  const path = fileURLToPath(
    new URL("../src/windows-preflight.ts", import.meta.url),
  );
  assert.throws(
    () =>
      execFileSync(process.execPath, [path], {
        env: { ...process.env, GITHUB_ACTIONS: "true" },
        stdio: "pipe",
      }),
    (error: Error & { status: number; stderr: Buffer }) =>
      error.status === 1 &&
      /Windows host preflight failed: (windowsX64|cleanEnvironment)/.test(
        error.stderr.toString(),
      ),
  );
});
