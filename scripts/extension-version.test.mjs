import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { requireManifestVersion } from "../extension/scripts/manifest-version.mjs";

test("the browser and npm version formats share the same numeric triplet", () => {
  for (const version of ["0.0.1", "0.1.0", "1.2.3", "65535.65535.65535"]) {
    assert.equal(requireManifestVersion(version), version);
  }
  for (const version of [
    null,
    undefined,
    123,
    "",
    "0.0.0",
    "01.2.3",
    "1.02.3",
    "1.2.00",
    "65536.0.0",
    "0.65536.0",
    "1.2.65536",
    "1.2",
    "1.2.3.4",
    "1.2.3-rc.1",
    "1.2.3+dev",
    "1.2.x",
  ]) {
    assert.throws(
      () => requireManifestVersion(version),
      /Invalid extension version/,
    );
  }
});

const repo = fileURLToPath(new URL("../", import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "bsp-release-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "extension/scripts"]) {
    await cp(path.join(repo, dir), path.join(root, dir), { recursive: true });
  }
  async function version(file, value) {
    const name = path.join(root, file);
    await mkdir(path.dirname(name), { recursive: true });
    await writeFile(name, JSON.stringify({ version: value }));
  }
  const run = (file, ...args) =>
    spawnSync(process.execPath, [path.join(root, "scripts", file), ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 10000,
    });
  return { root, version, run };
}

test("the version CLI rejects a prerelease before touching the workspace", async (t) => {
  const { root, version, run } = await fixture(t);
  await version("package.json", "1.2.3");
  const file = path.join(root, "package.json");
  const before = await readFile(file, "utf8");
  const result = run("release-version.mjs", "1.2.4-rc.1");
  assert.equal(await readFile(file, "utf8"), before);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid .*version/);
});

for (const [name, rootVersion, packageVersion, manifestVersion] of [
  ["stale build", "1.2.4", "1.2.4", "1.2.3"],
  ["stale package", "1.2.4", "1.2.3", "1.2.4"],
  ["stale workspace", "1.2.3", "1.2.4", "1.2.4"],
  ["uninstallable manifest", "1.2.65536", "1.2.65536", "1.2.65536"],
]) {
  test("packaging preserves existing archives on " + name, async (t) => {
    const { root, version, run } = await fixture(t);
    await version("package.json", rootVersion);
    await version("extension/package.json", packageVersion);
    await version("extension/dist-firefox/manifest.json", manifestVersion);
    const release = path.join(root, "release");
    await mkdir(release);
    const files = ["zip", "xpi"].map((ext) =>
      path.join(
        release,
        "bili-syncplay-extension-v" + packageVersion + "-firefox." + ext,
      ),
    );
    for (const file of files) await writeFile(file, "previous");
    const result = run("package-release.mjs", "--target=firefox");
    for (const file of files)
      assert.equal(await readFile(file, "utf8"), "previous");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /version/i);
  });
}
