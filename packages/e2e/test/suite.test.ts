import { execute, type Scenario } from "../src/runner.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  rmdir,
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
import { smokeRequirements } from "../src/smoke.js";
import { schedule } from "../src/coordinator.js";
import {
  checkContract,
  partialTraceability,
  verifyRun,
  verifyDomain,
  traceability,
  type Receipt,
} from "../src/suite-coverage.js";
import { verifyUpload, markSuite, cleanupSuite } from "../src/suite-files.js";
import { readVerified, writeReport, collectRun } from "../src/suite-report.js";
import { createRun, suiteDirectory } from "../src/run.js";
import { Diagnostics, digest, pageTag } from "../src/artifacts.js";

test("smoke must succeed in budget before any other domain starts", async () => {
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
});

test("independent domains start together and drain before reporting failure", async () => {
  const events: string[] = [];
  await assert.rejects(
    schedule(async (domain) => {
      events.push(domain);
      if (domain === "admin") throw Error("admin failure");
      if (domain === "pages") {
        await new Promise<void>((resolve) => setImmediate(resolve));
        events.push("pages finished");
      }
    }),
    /admin failure/,
  );
  assert.equal(events[0], "smoke");
  assert.deepEqual(events.slice(1, -1).sort(), [
    "admin",
    "pages",
    "resilience",
  ]);
  assert.equal(events.at(-1), "pages finished");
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
  const item = {
    ...control,
    browser: "153.0",
    pages: ["popup", "video"],
    operations: [],
  };
  const partial = partialTraceability([item]);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.scenarios[0].requirementIds, ["REQ-F033"]);
  assert.equal(partial.controls[0].runId, control.runId);
  assert.equal(partial.totals.operations, 0);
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
  const operations = verifyRun(receipt, attempt, counts);
  const partial = partialTraceability([
    { ...receipt, browser: "153.0", pages: ["video", "popup"], operations },
  ]);
  assert.equal(partial.complete, false);
  assert.equal(
    partial.operations.find((o) => o.operationKey === rule.operationKey)
      ?.groups[0].operationExecutionId,
    op.id,
  );
  assert.deepEqual(partial.scenarios[0].pages, ["video", "popup"]);
  assert.equal(operations.length, 1);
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

test("a passing late join cannot replace one missing journey assertion", async () => {
  for (const late of [true, false]) {
    const receipt: Receipt = {
      domain: "smoke",
      scenarioId: late ? "late-join" : "journey",
      runId: randomUUID(),
      attemptId: randomUUID(),
    };
    const attempt = new Attempt(receipt);
    const required = smokeRequirements(late);
    for (const op of required) {
      const execution = attempt.begin(op.operationKey);
      for (const key of op.requiredAssertionKeys)
        await execution.check(key, () => true);
    }
    const counts = { operations: required.length, groups: required.length };
    assert.equal(verifyRun(receipt, attempt, counts).length, required.length);
    if (late) continue;
    const evidence = attempt.evidence.filter(
      (item) => item.assertionKey !== "room.create/server-result",
    );
    assert.equal(evidence.length, attempt.evidence.length - 1);
    assert.throws(
      () =>
        verifyRun(
          receipt,
          { executions: attempt.executions, evidence },
          counts,
        ),
      /missing room\.create\/server-result/,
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
    browser: "153.1",
    failureKind: "browser",
  });
  receipt.files = d.verifiedDigests;
  const incomplete = await collectRun(
    suite.artifacts,
    suite.id,
    "ref",
    receipt,
    base,
  );
  assert.ok(incomplete.incomplete);
  assert.equal(incomplete.browser, "153.1");
  assert.equal(incomplete.kind, "browser");
  assert.equal(incomplete.failure, "room.create");
  assert.deepEqual(
    incomplete.approved.map((f) => f.name.split("/")[1]).sort(),
    ["metadata.json", "summary.md"],
  );
  const failure = await collectRun(
    suite.artifacts,
    suite.id,
    "ref",
    { ...receipt, domain: "pages" },
    base,
  );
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
  await mkdir(run.runtime);
  await assert.rejects(verify(), /Runtime root remains/);
  await assert.rejects(
    collectRun(suite.artifacts, suite.id, "ref", receipt, base),
    /Runtime root remains/,
  );
  await rmdir(run.runtime);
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
      id: "addresses",
      sensitive: true,
      async execute(run, output, metadata) {
        metadata.browser = "153.1";
        output.register("private-test-value");
        if (failure === "cleanup")
          run.defer(() => {
            throw Error("cleanup failed");
          });
        if (failure === "browser") throw Error("Browser page crashed");
        if (failure !== "cleanup")
          await output.step("room.create", async () => {
            if (failure === "scan")
              await output.json("server", { marker: "private-test-value" });
            if (failure === "artifact") await output.json("metadata", {});
            throw Error("Failed assertion private-test-value");
          });
      },
    };
    const receipt: Receipt = {
      domain: "pages",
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
        rejected(info) {
          receipt.rejection = info;
        },
        verified(_dir, _files, hashes) {
          receipt.files = hashes;
        },
      }),
    );
    if (failure === "scan" || failure === "artifact") {
      assert.equal(receipt.files, undefined);
      assert.deepEqual(receipt.rejection, {
        kind: failure,
        browser: "153.1",
        step: "room.create",
      });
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

test("route tags come from browser visits without query or room identifiers", () => {
  assert.equal(
    pageTag("http://127.0.0.1:3456/admin-next/rooms/ABC123?token=test"),
    "rooms",
  );
  assert.equal(
    pageTag("http://127.0.0.1:3456/admin-next/announcement"),
    "announcement",
  );
  assert.equal(pageTag("https://www.bilibili.com/video/BV1govclient"), "video");
  assert.equal(pageTag("https://example.invalid/admin-next/login"), undefined);
  assert.equal(pageTag("about:blank"), undefined);
});
