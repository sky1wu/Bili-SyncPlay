import assert from "node:assert/strict";
import test from "node:test";
import { changedPaths, needsBrowser } from "./browser-changes.mjs";

test("only known docs skip the browser suite", () => {
  const ordinary = [
    "README.md",
    "docs/development.zh-CN.md",
    "docs/reference/example.md",
  ];
  assert.equal(needsBrowser(ordinary), false);
  for (const file of [
    "docs/design/automated-real-browser-testing-requirements.zh-CN.md",
    "extension/src/content/index.ts",
    "server/src/app.ts",
    "packages/admin-ui/src/app.tsx",
    "packages/protocol/src/index.ts",
    "packages/e2e/src/site.ts",
    "bench/spike/browser.mjs",
    "package.json",
    "package-lock.json",
    "tsconfig.base.json",
    ".github/workflows/browser-e2e.yml",
    "scripts/browser-changes.mjs",
    "scripts/browser-changes.test.mjs",
    "docs/assets/custom.js",
    "unrecognized.md",
  ]) {
    assert.ok(needsBrowser([file]), file);
    assert.ok(needsBrowser([...ordinary, file]), file);
  }
  assert.ok(needsBrowser([]));
  for (const unknown of ["", "0".repeat(40), "refs/heads/main"])
    assert.ok(needsBrowser(changedPaths(unknown)));
});
