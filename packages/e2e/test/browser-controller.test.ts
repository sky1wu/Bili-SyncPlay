import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRun, withRun, workspace } from "../src/run.js";
import { rm } from "node:fs/promises";

// No VM or GitHub connection. Both Git lookup and the provisioner's receipt
// are controlled by this test. Exercise the actual cron/tag entry and lock.
test(
  "private dispatch fails closed on missing teardown and wrong release proof",
  { skip: process.platform !== "linux" },
  async () => {
    const run = await createRun();
    try {
      await withRun(run, async () => {
        const dir = run.runtime,
          bin = join(dir, "bin");
        await mkdir(bin);
        const sha = "a".repeat(40),
          digest = "c".repeat(64);
        const stub = async (name: string, body: string) =>
          writeFile(join(bin, name), "#!/bin/bash\nset -eu\n" + body + "\n", {
            mode: 0o700,
          });
        await stub("git", "echo " + sha + " refs/heads/main");
        await stub("alert", 'echo "$1" >> alerts');
        await writeFile(join(dir, "login-mode"), "unconfigured");
        await stub(
          "dispatch",
          `
if [[ "$CASE" == lost ]]; then exit 1; fi
node --input-type=module - "$@" <<'JS'
import {writeFileSync} from "node:fs";
const [, ,mode,commit,id,login,digest]=process.argv;
const status=process.env.CASE;
const ok="passed";
const batch={commit,id,started:Date.now(),ended:Date.now(),
stable:{chrome:ok,edge:ok,firefox:ok,chromeClock:ok,edgeClock:ok},
live:{video:ok,festival:status==="blocked"?"external-blocked":ok,bangumi:ok}};
const envelope={batch,preflight:true,cleanup:true,destroyed:status!=="dirty",verifiedDigest:status==="wrong"?"bad":digest};
writeFileSync(id+"/envelope.json",JSON.stringify(status==="offline"?null:envelope));
JS`,
        );
        const call = (mode: string, ...args: string[]) =>
          spawnSync(
            "bash",
            [join(workspace, "scripts/browser-controller.sh"), ...args],
            {
              cwd: dir,
              encoding: "utf8",
              env: { PATH: bin + ":" + process.env.PATH, CASE: mode },
            },
          );
        const release = ["release", sha, digest];
        assert.equal(call("ok", "release", "d".repeat(40), digest).status, 1);
        const green = call("ok", ...release);
        assert.equal(green.status, 0, green.stderr);
        assert.equal(JSON.parse(green.stdout).decision, "passed");
        assert.equal(call("wrong", ...release).status, 1);
        assert.equal(call("offline", "daily").status, 1);
        assert.equal(call("blocked", "daily").status, 0);
        assert.equal(call("blocked", "daily").status, 1);
        assert.equal(call("blocked", ...release).status, 1);
        assert.equal(call("dirty", "daily").status, 1);
        assert.equal(call("ok", ...release).status, 1);
        assert.match(
          await readFile(join(dir, "alerts"), "utf8"),
          /invalid-receipt\nmissing-cleanup/,
        );
      });
    } finally {
      await rm(run.artifacts, { recursive: true });
    }
  },
);
