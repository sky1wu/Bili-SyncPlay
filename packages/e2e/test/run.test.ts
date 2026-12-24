import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  writeFile,
  readFile,
  symlink,
  rename,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRun, withRun } from "../src/run.js";
import { execute } from "../src/runner.js";

test("failed startup still cleans in reverse, aggregates timeouts, retains artifacts and only closes once", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "run-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const run = await createRun(base, 100);
  const log: number[] = [];
  await assert.rejects(
    withRun(run, async () => {
      run.defer(() => {
        log.push(1);
        throw Error("close");
      });
      run.defer(async () => {
        log.push(2);
        await new Promise(() => {});
      });
      run.defer(() => {
        log.push(3);
        throw Error("another close");
      });
      await writeFile(join(run.artifacts, "report"), "safe");
      throw Error("startup");
    }),
    (e: AggregateError) =>
      e.errors.length === 2 && e.errors[1].errors.length === 3,
  );
  assert.deepEqual(log, [3, 2, 1]);
  assert.equal(run.close(), run.close());
  assert.throws(() => run.defer(() => {}));
  await assert.rejects(stat(run.runtime), { code: "ENOENT" });
  assert.equal(await readFile(join(run.artifacts, "report"), "utf8"), "safe");
});
test("runtime cleanup refuses redirected directories", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "run-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const run = await createRun(base);
  await rename(run.runtime, run.runtime + "-original");
  await symlink(run.artifacts, run.runtime, "junction");
  await assert.rejects(run.close(), AggregateError);
  assert.ok((await stat(run.artifacts)).isDirectory());
});
test("no scenarios, unmatched selectors or duplicate IDs cannot pass", async () => {
  const scenario = { id: "x", sensitive: false, async execute() {} };
  await assert.rejects(execute([]));
  await assert.rejects(execute([scenario], "not-x"));
  await assert.rejects(execute([scenario, scenario]));
});

test("a failed clock assertion is classified even without an assertion label", async (t) => {
  let report: string | undefined;
  await assert.rejects(
    execute(
      [
        {
          id: "clock-control",
          sensitive: true,
          async execute() {
            assert.equal("sustained-overprediction", "converged");
          },
        },
      ],
      undefined,
      {
        verified(dir) {
          report = dir;
          t.after(() => rm(dir, { recursive: true }));
        },
      },
    ),
    assert.AssertionError,
  );
  assert.ok(report);
  const metadata = JSON.parse(
    await readFile(join(report, "metadata.json"), "utf8"),
  );
  assert.equal(metadata.ok, false);
  assert.equal(metadata.failureKind, "assertion");
});
