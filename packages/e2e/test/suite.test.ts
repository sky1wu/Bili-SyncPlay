import { execute, type Scenario } from "../src/runner.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
  symlink,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { zipSync } from "fflate";
import { Attempt } from "../src/evidence.js";
import { catalog } from "../src/catalog.js";
import { schedule } from "../src/coordinator.js";
import {
  checkContract,
  verifyRun,
  verifyDomain,
  traceability,
  type Receipt,
} from "../src/suite-coverage.js";
import { verifyUpload, markSuite, cleanupSuite } from "../src/suite-files.js";
import { readVerified, writeReport, collectRun } from "../src/suite-report.js";
import { createRun, suiteDirectory } from "../src/run.js";
import { Diagnostics, digest } from "../src/artifacts.js";

test("smoke must succeed in budget before either long lane starts", async () => {
  for (const failure of ["assertion", "timeout"]) {
    const calls: string[] = [];
    let now = 0;
    await assert.rejects(
      schedule(
        async (domain) => {
          calls.push(domain);
          if (failure === "assertion") throw Error("first failure");
          now = 300001;
        },
        () => now,
      ),
    );
    assert.deepEqual(calls, ["smoke"]);
  }
  const calls: string[] = [];
  await assert.rejects(
    schedule(async (domain) => {
      calls.push(domain);
      if (domain === "admin") throw Error("admin failure");
    }),
    /admin failure/,
  );
  assert.deepEqual(calls, ["smoke", "pages", "admin", "resilience"]);
});

test("an empty, incomplete or repeated domain cannot pass", () => {
  checkContract();
  assert.throws(() => traceability([]));
  assert.throws(() => verifyDomain("admin", []));
  const control: Receipt = {
    domain: "resilience",
    scenarioId: "memory-restart",
    attemptId: randomUUID(),
    runId: randomUUID(),
  };
  const item = { ...control, browser: "test", operations: [] };
  assert.throws(() => traceability([item, item]), /Duplicate run/);
  assert.deepEqual(
    verifyRun(control, { executions: [], evidence: [] }, undefined),
    [],
  );
  assert.throws(() =>
    verifyRun(
      { ...control, scenarioId: "reaper" },
      { executions: [], evidence: [] },
      undefined,
    ),
  );
});

test("a valid operation needs complete evidence bound to its original attempt", async () => {
  const receipt: Receipt = {
    domain: "resilience",
    scenarioId: "reaper",
    runId: randomUUID(),
    attemptId: randomUUID(),
  };
  const rule = catalog.find(
    (o) => o.operationKey === "reaper.failed-first-announcement.retry-converge",
  )!;
  const attempt = new Attempt(receipt);
  const op = attempt.begin(rule.operationKey);
  for (const name of rule.requiredAssertionKeys)
    await op.check(name, () => true);
  const counts = { operations: 1, groups: 1 };
  assert.equal(verifyRun(receipt, attempt, counts).length, 1);
  assert.throws(
    () => verifyRun({ ...receipt, attemptId: randomUUID() }, attempt, counts),
    /Mixed/,
  );
  assert.throws(() => verifyRun(receipt, attempt, { ...counts, groups: 2 }));
  for (const category of ["peer-result", "stability-window"]) {
    assert.throws(() =>
      verifyRun(
        receipt,
        {
          executions: attempt.executions,
          evidence: attempt.evidence.filter((row) => row.category !== category),
        },
        counts,
      ),
    );
  }
});

test("one suite uploads only its sealed list and cleans only its own root", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "browser-upload-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const suite = await createRun(base);
  await suite.close();
  await markSuite(suite.id, base);
  const other = await createRun(base);
  await other.close();
  const receipt: Receipt = {
    domain: "smoke",
    scenarioId: "journey",
    attemptId: randomUUID(),
    runId: randomUUID(),
  };
  const run = await createRun(base, 15000, suite.id);
  receipt.runId = run.id;
  const d = new Diagnostics(run, true);
  d.register("test-invite-value");
  await assert.rejects(
    d.step("room.create", async () => {
      throw Error("test-invite-value");
    }),
  );
  await run.close();
  await d.finish(false, {
    scenarioId: receipt.scenarioId,
    attemptId: receipt.attemptId,
    commit: "ref",
    suiteId: suite.id,
  });
  receipt.files = d.verifiedDigests;
  const failure = await collectRun(suite.artifacts, suite.id, "ref", receipt);
  assert.equal(failure.failure, "room.create");
  await assert.rejects(collectRun(suite.artifacts, suite.id, "other", receipt));
  const summary = await writeReport(suite.artifacts, "summary.md", "Safe");
  const manifest = await writeReport(
    suite.artifacts,
    "manifest.json",
    JSON.stringify({
      suiteId: suite.id,
      commit: "ref",
      files: [summary, ...failure.approved],
    }),
  );
  await writeFile(join(suite.artifacts, "not-approved.txt"), "unrelated");
  const verify = () => verifyUpload(suite.id, manifest.hash, "ref", base);
  const { paths } = await verify();
  assert.equal(paths.length, failure.approved.length + 1);
  assert.ok(!paths.some((p) => p.includes("not-approved")));
  await assert.rejects(verifyUpload(suite.id, manifest.hash, "old", base));
  await writeFile(
    join(run.artifacts, "steps.json"),
    '{"leak":"test-invite-value"}',
  );
  await assert.rejects(verify(), /Changed diagnostic/);
  await writeFile(join(suite.artifacts, "manifest.json"), "{}");
  await assert.rejects(verify(), /Manifest changed/);
  await assert.rejects(cleanupSuite(other.id, base));
  await assert.rejects(cleanupSuite("../" + suite.id, base));
  await cleanupSuite(suite.id, base);
  await assert.rejects(stat(suite.artifacts), { code: "ENOENT" });
  assert.ok((await stat(other.artifacts)).isDirectory());
});

test("upload rejects archived secrets, sensitive traces and redirected paths", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "browser-scan-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const suite = await createRun(base);
  await suite.close();
  const run = await createRun(base, 15000, suite.id);
  await run.close();
  const name = run.id + "/owner-trace.zip";
  const path = join(suite.artifacts, name);
  const clean = zipSync({ "record.trace": Buffer.from('{"ok":true}') });
  await writeFile(path, clean);
  await assert.rejects(
    readVerified(suite.artifacts, { name, hash: digest(clean) }),
    /Unapproved/,
  );
  for (const secret of ["Bearer test", "Cookie: test"]) {
    const dirty = zipSync({
      "record.trace": Buffer.from("{}"),
      "request.har": Buffer.from(JSON.stringify({ secret })),
    });
    await writeFile(path, dirty);
    await assert.rejects(
      readVerified(suite.artifacts, { name, hash: digest(dirty) }, false),
      /Blocked/,
    );
  }
  const link = randomUUID();
  await symlink(
    suite.artifacts,
    join(base, ".tmp", "e2e-artifacts", link),
    "junction",
  );
  await assert.rejects(suiteDirectory(link, base));
  await assert.rejects(
    readVerified(suite.artifacts, { name: "../summary.md", hash: "" }),
  );
});

test("failure reports survive teardown, and rejected artifacts never produce a receipt", async (t) => {
  const suite = await createRun();
  await suite.close();
  await markSuite(suite.id);
  t.after(() => cleanupSuite(suite.id));
  for (const failure of [
    "assertion",
    "cleanup",
    "browser",
    "scan",
    "artifact",
  ]) {
    const scenario: Scenario = {
      id: "journey",
      sensitive: true,
      async execute(run, output) {
        output.register("private-test-value");
        if (failure === "cleanup")
          run.defer(() => {
            throw Error("cleanup failed");
          });
        if (failure === "browser") throw Error("Browser page crashed");
        if (failure === "assertion")
          await output.step("room.create", async () => {
            throw Error("Failed assertion private-test-value");
          });
        if (failure === "scan")
          await output.json("server", { marker: "private-test-value" });
        if (failure === "artifact") await output.json("metadata", {});
      },
    };
    const receipt: Receipt = {
      domain: "smoke",
      scenarioId: scenario.id,
      runId: "",
      attemptId: "",
    };
    await assert.rejects(
      execute([scenario], undefined, {
        suiteId: suite.id,
        started(_scenario, runId, attemptId) {
          Object.assign(receipt, { runId, attemptId });
        },
        verified(_dir, _files, hashes) {
          receipt.files = hashes;
        },
      }),
    );
    if (failure === "scan" || failure === "artifact") {
      assert.equal(receipt.files, undefined);
      continue;
    }
    const meta = JSON.parse(
      await readFile(
        join(suite.artifacts, receipt.runId, "metadata.json"),
        "utf8",
      ),
    );
    const record = await collectRun(
      suite.artifacts,
      suite.id,
      meta.commit,
      receipt,
    );
    assert.equal(record.kind, failure);
    assert.equal(
      record.failure,
      failure === "cleanup"
        ? "setup-or-cleanup"
        : failure === "browser"
          ? "scenario"
          : "room.create",
    );
    assert.ok(!JSON.stringify(record).includes("private-test-value"));
  }
});
