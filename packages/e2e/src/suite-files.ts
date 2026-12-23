import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { digest, scan } from "./artifacts.js";
import { requireRemoved, suiteDirectory, workspace } from "./run.js";
import { readVerified, type Upload } from "./suite-report.js";

export async function verifyUpload(
  suiteId: string,
  manifestHash: string,
  commit: string,
  base = workspace,
) {
  const dir = await suiteDirectory(suiteId, base);
  const data = await readFile(join(dir, "manifest.json"));
  if (digest(data) !== manifestHash) throw Error("Manifest changed");
  scan("manifest.json", data, []);
  const manifest = JSON.parse(data.toString("utf8"));
  assert.ok(
    manifest.suiteId === suiteId &&
      manifest.commit === commit &&
      Array.isArray(manifest.files),
    "Wrong suite or commit",
  );
  const approved = new Set<string>();
  let bytes = 0;
  for (const file of manifest.files as Upload[]) {
    if (file.name.includes("/"))
      await requireRemoved(file.name.split("/")[0], base);
    if (approved.has(file.name)) throw Error("Duplicate artifact");
    // No wildcard expansion. Re-open exactly the bytes approved in the worker.
    bytes += (await readVerified(dir, file)).length;
    approved.add(file.name);
  }
  if (!approved.has("summary.md")) throw Error("Missing summary");
  return { paths: [...approved].map((name) => join(dir, name)), bytes };
}
// A plain scenario directory is never a cleanup target, even with a valid UUID.
function owner(id: string) {
  return JSON.stringify([
    id,
    process.env.GITHUB_RUN_ID,
    process.env.GITHUB_RUN_ATTEMPT,
  ]);
}
export async function markSuite(id: string, base = workspace) {
  const root = await suiteDirectory(id, base);
  await writeFile(join(root, ".suite-owner"), owner(id), { flag: "wx" });
}
export async function cleanupSuite(suiteId: string, base = workspace) {
  const dir = await suiteDirectory(suiteId, base);
  assert.equal(
    await readFile(join(dir, ".suite-owner"), "utf8"),
    owner(suiteId),
    "Wrong suite owner",
  );
  await rm(dir, { recursive: true });
}
