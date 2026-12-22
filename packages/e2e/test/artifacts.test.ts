import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { Diagnostics, scan } from "../src/artifacts.js";
import { createRun } from "../src/run.js";

test("rejects sensitive HAR, nested trace payloads and driver records", () => {
  for (const secret of [
    "Bearer sample",
    "Cookie: sample",
    "ABC456:0123456789abcdef",
    "Authorization: sample",
    "test-password",
  ]) {
    const secrets = ["test-password"];
    const record = Buffer.from(JSON.stringify({ value: secret }));
    for (const name of ["trace.har", "webdriver.ndjson", "server.json"])
      assert.throws(() => scan(name, record, secrets));
    assert.throws(() =>
      scan("trace.zip", zipSync({ "test.trace": record }), secrets),
    );
  }
  assert.throws(() =>
    scan(
      "headers.har",
      Buffer.from(
        JSON.stringify({ headers: [{ name: "Cookie", value: "other" }] }),
      ),
      [],
    ),
  );
  assert.throws(() =>
    scan("headers.json", Buffer.from('{"text":"test-\\u0070assword"}'), [
      "test-password",
    ]),
  );
  scan(
    "console.json",
    Buffer.from(JSON.stringify([{ role: "member", type: "worker-present" }])),
    [],
  );
  assert.throws(() =>
    scan(
      "console.json",
      Buffer.from(JSON.stringify(["member:worker-present"])),
      [],
    ),
  );
  const clean = zipSync({ "trace.trace": Buffer.from('{"ok":true}') });
  scan("trace.zip", clean, []);
  assert.throws(() => scan("trace.zip", clean.subarray(0, 30), []));
  assert.throws(() => scan("trace.zip", zipSync({ "trace.trace": clean }), []));
});
test("a scan failure leaves a safe summary only", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "artifact-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = await createRun(dir);
  const diag = new Diagnostics(run, true);
  await run.close();
  diag.register("test-password");
  await diag.json("log", { field: "test-password" });
  await writeFile(join(run.artifacts, "unexpected.har"), "{}");
  await assert.rejects(diag.finish(true, {}), /Blocked/);
  assert.deepEqual(await readdir(run.artifacts), ["summary.md"]);
});
