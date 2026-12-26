import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";

export const stableKeys = [
  "chrome",
  "edge",
  "firefox",
  "chromeClock",
  "edgeClock",
] as const;
export const liveKeys = ["video", "festival", "bangumi"] as const;
export type Outcome =
  "passed" | "product-failed" | "external-blocked" | "infrastructure-error";
type Live = Outcome | "not-run";
export type Batch = {
  commit: string;
  id: string;
  stable: Record<
    (typeof stableKeys)[number],
    Exclude<Outcome, "external-blocked"> | "not-run"
  >;
  live: Record<(typeof liveKeys)[number], Live>;
  started: number;
  ended: number;
};
export type Request = {
  id: string;
  commit: string;
  login: boolean;
  releaseDigest?: string;
};
type Receipt = {
  batch: Batch;
  preflight: boolean;
  cleanup: boolean;
  destroyed: boolean;
  login?: Outcome;
  verifiedDigest?: string;
};
type RecordRow = {
  id: string;
  at: number;
  commit: string;
  available: boolean;
  stable: Outcome;
  live: Outcome;
  login: Outcome | "unconfigured";
};
const day = 86400000;
const outcomes = [
  "passed",
  "product-failed",
  "external-blocked",
  "infrastructure-error",
];
function outcome(raw: unknown): Outcome {
  assert.ok(
    typeof raw === "string" && outcomes.includes(raw),
    "Invalid outcome",
  );
  return raw as Outcome;
}
function worst(results: Outcome[]): Outcome {
  for (const v of [
    "infrastructure-error",
    "product-failed",
    "external-blocked",
  ] as const)
    if (results.includes(v)) return v;
  return "passed";
}
function identity(commit: string, id: string) {
  assert.equal(typeof commit, "string");
  assert.equal(typeof id, "string");
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.match(
    id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
}
export function evaluate(
  request: Request,
  receipt: Receipt | null,
  history: RecordRow[],
  now: number,
) {
  const { id, commit, releaseDigest, login } = request;
  identity(commit, id);
  assert.ok(Number.isSafeInteger(now) && now > 0);
  const release = releaseDigest !== undefined;
  if (release) {
    assert.equal(typeof releaseDigest, "string");
    assert.match(releaseDigest, /^[0-9a-f]{64}$/);
  }
  assert.equal(typeof login, "boolean");
  const ids = new Set([id]);
  let last = 0;
  for (const r of history) {
    identity(r.commit, r.id);
    assert.ok(
      !ids.has(r.id) && Number.isSafeInteger(r.at) && r.at > last && r.at < now,
    );
    ids.add(r.id);
    last = r.at;
    outcome(r.stable);
    outcome(r.live);
    assert.equal(typeof r.available, "boolean");
    if (r.login !== "unconfigured") outcome(r.login);
  }
  const row: RecordRow = {
    id,
    commit,
    at: now,
    available: !!receipt,
    stable: "infrastructure-error",
    live: "infrastructure-error",
    login: login ? "infrastructure-error" : "unconfigured",
  };
  const alerts: string[] = [];
  if (receipt === null) alerts.push("runner-offline");
  else {
    const b = receipt.batch;
    assert.ok(b.id === id && b.commit === commit, "Unexpected receipt");
    assert.ok(
      Number.isSafeInteger(b.started) &&
        Number.isSafeInteger(b.ended) &&
        b.started <= b.ended &&
        b.ended <= now &&
        now - b.started <= day &&
        b.started > last,
      "Stale or concurrent run",
    );
    if (
      receipt.preflight !== true ||
      receipt.cleanup !== true ||
      receipt.destroyed !== true
    )
      alerts.push("isolation-failed");
    if (release && receipt.verifiedDigest !== releaseDigest)
      alerts.push("artifact-unverified");
    const stable: Outcome[] = [];
    let stopped = false;
    for (const key of stableKeys) {
      const value = b.stable[key];
      if (stopped) {
        assert.equal(value, "not-run");
        continue;
      }
      const result = outcome(value);
      assert.notEqual(result, "external-blocked");
      stable.push(result);
      stopped = result === "infrastructure-error";
    }
    row.stable = worst(stable);
    const live: Outcome[] = [];
    for (const key of liveKeys) {
      const value = b.live[key];
      if (stopped) {
        assert.equal(value, "not-run");
        continue;
      }
      if (value === "not-run") {
        assert.equal(live.at(-1), "external-blocked");
        stopped = true;
      } else {
        const result = outcome(value);
        live.push(result);
        stopped = result === "infrastructure-error";
      }
    }
    if (live.length) row.live = worst(live);
    if (login) row.login = outcome(receipt.login ?? "infrastructure-error");
    else assert.equal(receipt.login, undefined);
    if (row.stable !== "passed") alerts.push("stable-" + row.stable);
    if (login && row.login !== "passed") alerts.push("login-" + row.login);
    if (
      live.length &&
      (row.live === "product-failed" || row.live === "infrastructure-error")
    )
      alerts.push("live-" + row.live);
  }
  if (alerts.includes("isolation-failed")) {
    row.stable = "infrastructure-error";
    row.live = "infrastructure-error";
    if (login) row.login = "infrastructure-error";
  }
  const previous = history.at(-1);
  const lastValid = history
    .slice()
    .reverse()
    .find((r) => r.live === "passed" || r.live === "product-failed");
  const blocked = row.live === "external-blocked";
  const stale = now - (lastValid?.at ?? history[0]?.at ?? now) > day;
  if (blocked && (release || previous?.live === "external-blocked" || stale))
    alerts.push("live-external-blocked");
  if ((blocked || row.live === "infrastructure-error") && stale)
    alerts.push("live-stale");

  const week = [...history, row].filter((r) => now - r.at < 7 * day);
  const weekly = {
    runs: week.length,
    available: week.filter((r) => r.available).length,
    product: week.filter((r) =>
      [r.live, r.stable, r.login].includes("product-failed"),
    ).length,
    external: week.filter((r) => [r.live, r.login].includes("external-blocked"))
      .length,
    infrastructure: week.filter((r) =>
      [r.live, r.stable, r.login].includes("infrastructure-error"),
    ).length,
  };
  return {
    row,
    weekly,
    alerts,
    decision: alerts.length ? "stop" : blocked ? "advisory" : "passed",
  };
}

// Run only on the trusted controller. An isolated worker cannot attest its
// own destruction. Input is the controller's envelope, never a PR artifact.
if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        receipt: { type: "string" },
        history: { type: "string" },
        mode: { type: "string" },
        digest: { type: "string" },
        login: { type: "string" },
        id: { type: "string" },
        commit: { type: "string" },
      },
    });
    const { receipt, history, mode, digest, login, id, commit } = values;
    assert.ok(
      receipt &&
        history &&
        id &&
        commit &&
        (login === "configured" || login === "unconfigured"),
    );
    assert.ok(
      (mode === "daily" && digest === undefined) ||
        (mode === "release" && digest !== undefined),
    );
    const rows = existsSync(history)
      ? readFileSync(history, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
    const result = evaluate(
      { id, commit, login: login === "configured", releaseDigest: digest },
      JSON.parse(readFileSync(receipt, "utf8")),
      rows,
      Date.now(),
    );
    appendFileSync(history, JSON.stringify(result.row) + "\n", { mode: 0o600 });
    console.log(JSON.stringify(result));
    if (result.decision === "stop") process.exitCode = 1;
  } catch {
    console.error(
      "Browser controller stopped: invalid, missing or stale evidence",
    );
    process.exitCode = 1;
  }
}
