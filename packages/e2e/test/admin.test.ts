import test from "node:test";
import assert from "node:assert/strict";
import { catalog } from "../src/catalog.js";
import { verifyAdminScope } from "../src/operations.js";
import { spaced } from "../src/admin-page.js";

const adminIds = ["040", "041", "042", "043", "044", "045"].map(
  (id) => "REQ-F" + id,
);

test("the admin matrix requires all 147 M4 operation keys", () => {
  const required = catalog
    .filter((operation) => adminIds.includes(operation.requirementId))
    .map((operation) => operation.operationKey);
  assert.equal(required.length, 147);
  assert.equal(
    required.filter((key) => key.startsWith("admin.auth.")).length,
    5,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.navigation.")).length,
    6,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.page.")).length,
    63,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.governance.")).length,
    31,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.client-observe.")).length,
    9,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.authorization.")).length,
    6,
  );
  assert.equal(
    required.filter((key) => key.startsWith("admin.announcement.")).length,
    19,
  );
  assert.equal(
    required.filter(
      (key) =>
        key.startsWith("announcement.observe.") ||
        key.startsWith("announcement.dismiss."),
    ).length,
    8,
  );
  assert.equal(verifyAdminScope(required), 147);
  for (const key of required)
    assert.throws(
      () => verifyAdminScope(required.filter((other) => other !== key)),
      /missing or unexpected admin operations/,
    );
  assert.throws(() => verifyAdminScope([...required, "room.create"]));
});

test("Ant Design's spaced two-character button labels still match", () => {
  assert.ok(spaced("登录").test("登 录"));
  assert.ok(spaced("登录").test("登录"));
  assert.ok(!spaced("登录").test("注册"));
  assert.ok(spaced("重试").test("重 试"));
});
