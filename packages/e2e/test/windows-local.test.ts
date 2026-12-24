import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer, Server } from "node:http";
import { prepareServer } from "../src/server.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { Diagnostics } from "../src/artifacts.js";
import { createRun, requireRemoved, withRun, workspace } from "../src/run.js";
import { smoke, smokeRequirements } from "../src/smoke.js";
import { verifyColdStart } from "../src/site.js";
import { edgeProfile } from "../src/windows-edge.js";
import {
  packEdgeReport,
  requireCleanCheckout,
  requireManualWindows,
} from "../src/windows-local.js";

test("the local Edge command rejects automation and other platforms", () => {
  requireManualWindows("win32", "x64", ["Path"]);
  for (const key of [
    "CI",
    "GitHub_Actions",
    "runner_os",
    "ACTIONS_RUNTIME_URL",
  ]) {
    assert.throws(() => requireManualWindows("win32", "x64", [key]));
  }
  assert.throws(() => requireManualWindows("linux", "x64", []));
  assert.throws(() => requireManualWindows("win32", "arm64", []));
});

test("the recorded commit must still be checked out and clean", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "edge-source-"));
  t.after(() => rm(cwd, { recursive: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("clone", "--quiet", "--shared", "--no-tags", workspace, ".");
  const commit = git("rev-parse", "HEAD");
  requireCleanCheckout(commit, cwd);
  assert.throws(() => requireCleanCheckout("f".repeat(40), cwd));
  const ignored = join(cwd, "extension", "src", "ignored.log");
  await writeFile(ignored, "ignored");
  assert.throws(() => requireCleanCheckout(commit, cwd));
  await rm(ignored);
  await writeFile(join(cwd, "source.ts"), "untracked");
  assert.throws(() => requireCleanCheckout(commit, cwd));
  git("add", "source.ts");
  assert.throws(() => requireCleanCheckout(commit, cwd));
});

test("the temporary Windows home has standard shell folders and never reuses a profile", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "edge-profile-"));
  const run = await createRun(base);
  const other = await createRun(base);
  t.after(() => other.close());
  t.after(() => rm(base, { recursive: true }));
  const { profile: previous } = await edgeProfile(other);
  const marker = join(previous, "keep");
  await writeFile(marker, "other");
  await assert.rejects(
    withRun(run, async () => {
      const { profile, env } = await edgeProfile(run);
      assert.equal(profile, join(run.runtime, "edge", "profile"));
      for (const [folder, key] of [
        ["Local", env.LOCALAPPDATA],
        ["Roaming", env.APPDATA],
      ]) {
        assert.equal(key, join(env.USERPROFILE, "AppData", folder));
        assert.ok((await stat(key)).isDirectory());
      }
      assert.equal(env.TEMP, env.USERPROFILE);
      assert.equal(env.TMP, env.USERPROFILE);
      assert.deepEqual(Object.keys(env).sort(), [
        "APPDATA",
        "LOCALAPPDATA",
        "SystemRoot",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "WINDIR",
      ]);
      await edgeProfile(run);
    }),
    { code: "EEXIST" },
  );
  await requireRemoved(run.id, base);
  assert.equal(await readFile(marker, "utf8"), "other");
});

test("pack only verified Edge diagnostics, preserve failure status and refuse tampering", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "edge-archive-"));
  t.after(() => rm(base, { recursive: true }));
  const run = await createRun(base);
  await run.close();
  const output = new Diagnostics(run, true);
  const files = await output.finish(false, {
    scenarioId: "windows-edge-local",
  });
  const pack = () =>
    packEdgeReport(run.artifacts, files, output.verifiedDigests);
  await writeFile(join(run.artifacts, "unexpected.txt"), "never include");
  await pack();
  const data = unzipSync(await readFile(join(run.artifacts, "edge-local.zip")));
  assert.deepEqual(Object.keys(data).sort(), [...files].sort());
  assert.equal(
    JSON.parse(Buffer.from(data["metadata.json"]).toString()).ok,
    false,
  );
  await assert.rejects(pack(), { code: "EEXIST" });
  await writeFile(join(run.artifacts, "metadata.json"), "{}");
  await assert.rejects(pack(), /Changed diagnostic/);
});

test("an occupied loopback port fails setup without closing the incumbent", async (t) => {
  const incumbent = createServer();
  incumbent.listen(0, "127.0.0.1");
  await once(incumbent, "listening");
  t.after(() => {
    incumbent.close();
  });
  const address = incumbent.address();
  assert.ok(address && typeof address !== "string");
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, "listen", function (this: Server) {
    return Reflect.apply(listen, this, [address.port, "127.0.0.1"]);
  });
  const base = await mkdtemp(join(tmpdir(), "edge-port-"));
  t.after(() => rm(base, { recursive: true }));
  const run = await createRun(base);
  await assert.rejects(
    withRun(run, () => prepareServer(run)),
    { code: "EADDRINUSE" },
  );
  assert.ok(incumbent.listening);
  await requireRemoved(run.id, base);
});

test("Edge sync runs two fresh profiles and forbids reusing either one", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "edge-pair-"));
  t.after(() => rm(base, { recursive: true }));
  const run = await createRun(base);
  await withRun(run, async () => {
    const [a, b] = await Promise.all([
      edgeProfile(run, "owner"),
      edgeProfile(run, "member"),
    ]);
    assert.notEqual(a.profile, b.profile);
    for (const name of [
      "USERPROFILE",
      "LOCALAPPDATA",
      "APPDATA",
      "TEMP",
      "TMP",
    ] as const) {
      assert.notEqual(a.env[name], b.env[name]);
    }
    await assert.rejects(edgeProfile(run, "owner"), { code: "EEXIST" });
    await assert.rejects(edgeProfile(run, "member"), { code: "EEXIST" });
  });
  await requireRemoved(run.id, base);
});

test("Edge requires the journey except clipboard access and keeps sensitive diagnostics", () => {
  const sync = smoke("windows-edge-sync");
  assert.notEqual(sync.id, smoke("journey").id);
  assert.equal(sync.sensitive, true);
  assert.equal(sync.cleanupTimeoutMs, 45000);
  const operations = smokeRequirements(false, true).map(
    (op) => op.operationKey,
  );
  assert.deepEqual(operations, [
    "room.create",
    "room.join-button",
    "page.video.share",
    "playback.user.play",
    "playback.user.seek",
    "playback.user.set-rate",
    "playback.user.pause",
    "room.leave",
  ]);
  assert.ok(
    smokeRequirements(false).some(
      (op) => op.operationKey === "room.copy-invite",
    ),
  );
});

test("cold-start evidence rejects attempted play even when playback was blocked", () => {
  const mount = { muted: true, attribute: true, activated: false };
  const state = {
    ...mount,
    paused: true,
    plays: 0,
    playCalls: 0,
    mounts: [mount],
  };
  assert.deepEqual(verifyColdStart(state), state);
  for (const invalid of [
    { playCalls: 1 },
    { plays: 1 },
    { paused: false },
    { activated: true },
    { attribute: false },
    { muted: false },
    { mounts: [] },
    { mounts: [{ ...mount, muted: false }, mount] },
    { mounts: [mount, { ...mount, activated: true }] },
  ])
    assert.throws(
      () => verifyColdStart({ ...state, ...invalid }),
      /before play/,
    );
});
