import assert from "node:assert/strict";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { digest, scan } from "./artifacts.js";
import { browserVersion, safeFailureStep } from "./runner.js";
import { requireRemoved, requireRunId, workspace } from "./run.js";
import { verifyRun, type Receipt, type Result } from "./suite-coverage.js";

export type Upload = { name: string; hash: string };
const diagnostic =
  /^(?:(?:metadata|steps|console|server|admin|playback|evidence)\.json|summary\.md|[a-z0-9-]+-masked\.png|[a-z0-9-]+-trace\.zip)$/;

export async function readVerified(
  dir: string,
  file: Upload,
  sensitive = true,
) {
  const parts = file.name.split("/");
  if (parts.length === 2) {
    requireRunId(parts[0]);
    if (!diagnostic.test(parts[1]) || (sensitive && parts[1].endsWith(".zip")))
      throw Error("Unapproved diagnostic");
  } else if (
    ![
      "traceability.json",
      "traceability.md",
      "summary.md",
      "round.json",
    ].includes(file.name)
  )
    throw Error("Unapproved report");
  const path = join(dir, file.name);
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > 16 * 1024 * 1024 ||
    (await realpath(path)) !== path
  )
    throw Error("Unsafe file");
  const bytes = await readFile(path);
  // The original digest is computed in the same pass that checks secrets and masked images.
  if (digest(bytes) !== file.hash) throw Error("Changed diagnostic");
  if (!file.name.endsWith(".png")) scan(file.name, bytes, []);
  return bytes;
}

export async function writeReport(
  dir: string,
  name: string,
  data: string,
): Promise<Upload> {
  const bytes = Buffer.from(data);
  scan(name, bytes, []);
  await writeFile(join(dir, name), bytes, { flag: "wx" });
  return { name, hash: digest(bytes) };
}

export async function collectRun(
  dir: string,
  suiteId: string,
  commit: string,
  receipt: Receipt,
  base = workspace,
) {
  const { runId, attemptId, scenarioId, domain, files } = receipt;
  const prefix = requireRunId(runId) + "/";
  requireRunId(attemptId);
  await requireRemoved(runId, base);
  if (!files) throw Error("Missing diagnostic receipt");
  const approved: Upload[] = [];
  const json = new Map<string, Buffer>();
  let bytes = 0;
  for (const [name, hash] of Object.entries(files)) {
    const file = { name: prefix + name, hash };
    const data = await readVerified(dir, file);
    bytes += data.length;
    if (name.endsWith(".json")) json.set(name, data);
    approved.push(file);
  }
  const parse = (name: string) => JSON.parse(json.get(name)!.toString("utf8"));
  const meta = parse("metadata.json");
  if (
    meta.commit !== commit ||
    meta.suiteId !== suiteId ||
    meta.runId !== runId ||
    meta.scenarioId !== scenarioId ||
    meta.attemptId !== attemptId ||
    meta.sensitive !== true
  )
    throw Error("Mismatched receipt");
  const steps: {
    name: string;
    passed: boolean;
    operationExecutionId: string | null;
  }[] = parse("steps.json");
  const first = steps.find((s) => s.passed !== true);
  const browser = browserVersion(meta.browser);
  if (meta.ok !== true || first || meta.failure) {
    const step = safeFailureStep(first?.name);
    let incomplete = false;
    if (
      domain === "smoke" &&
      (step === "room.create" || step === "room.join-button")
    ) {
      const playback = json.has("playback.json")
        ? parse("playback.json")
        : null;
      const sample =
        playback?.samples?.[0] ?? playback?.observations?.beforeShare;
      incomplete = !(
        sample?.owner &&
        sample.member &&
        Number.isFinite(sample.at) &&
        Number.isFinite(sample.owner.time) &&
        (sample.member.media === false ||
          Number.isFinite(sample.member.time)) &&
        json.has("console.json") &&
        json.has("server.json") &&
        files["owner-masked.png"] &&
        files["member-masked.png"]
      );
    }
    return {
      approved: incomplete
        ? approved.filter((f) => /\/(metadata\.json|summary\.md)$/.test(f.name))
        : approved,
      incomplete,
      bytes,
      browser,
      failure: step,
      kind: meta.failureKind ?? "scenario",
    };
  }
  assert.ok(
    steps.length &&
      steps.some((s) => s.name === "scenario" && s.passed === true),
    "Missing execution",
  );
  assert.ok(
    Array.isArray(meta.pages) && meta.pages.length > 0,
    "Missing observed page tags",
  );
  if (["restart", "resync", "reaper"].includes(scenarioId)) {
    assert.equal(
      meta.redis,
      process.env.REDIS_URL?.trim() ? "external" : "managed",
      "Unexpected Redis mode",
    );
  }
  // Temporary E2E-506 negative control for this PR only. Never merge.
  const records: Parameters<typeof verifyRun>[1] = parse("evidence.json");
  if (scenarioId === "journey") {
    const key = "room.create/server-result";
    const selected = records.evidence.filter((e) => e.assertionKey === key);
    assert.equal(selected.length, 1);
    records.evidence = records.evidence.filter((e) => e !== selected[0]);
    console.log("E2E-506 negative control removed one journey assertion", key);
  }
  const operations = verifyRun(receipt, records, meta.coverage);
  const recorded = steps.filter((s) => s.operationExecutionId !== null);
  assert.equal(
    recorded.length,
    operations.length,
    "Unaccounted operation step",
  );
  for (const operation of operations)
    assert.ok(
      recorded.some(
        (s) =>
          s.name === operation.operationKey &&
          s.operationExecutionId === operation.operationExecutionId,
      ),
      "Missing operation step",
    );
  const result: Result = {
    domain,
    scenarioId,
    runId,
    attemptId,
    browser,
    redis: meta.redis,
    pages: meta.pages,
    operations,
  };
  return {
    approved: approved.filter((f) =>
      /\/(metadata\.json|summary\.md)$/.test(f.name),
    ),
    bytes,
    browser,
    result,
  };
}
