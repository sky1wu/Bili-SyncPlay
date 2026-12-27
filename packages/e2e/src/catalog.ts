import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { workspace } from "./run.js";

const ui = "initiator-visible",
  peer = "peer-result",
  stable = "stability-window",
  server = "server-result";
export type Category = typeof ui | typeof peer | typeof stable | typeof server;
const policies = new Map<string, Category[]>([
  ["local-visible", [ui]],
  ["local-stable", [ui, stable]],
  ["server-roundtrip", [ui, server]],
  ["server-observed-visible", [ui, server, stable]],
  ["peer-sync", [ui, peer]],
  ["peer-sync-strict", [ui, peer, stable]],
]);
export interface Operation {
  operationKey: string;
  requirementId: string;
  priority: string;
  assertionPolicy: string;
  requiredAssertionKeys: string[];
  requiredAssertionCategories: Category[];
  assertions: Record<string, Category>;
}

// Expand multiple brace groups as a Cartesian product. Wildcards and
// unexpanded values are never legal in an execution record.
function expand(pattern: string): string[] {
  const group = pattern.match(/\{([^{}]+)\}/);
  if (group)
    return group[1]
      .split(",")
      .flatMap((item) => expand(pattern.replace(group[0], item)));
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(pattern))
    throw Error("Invalid operation: " + pattern);
  return [pattern];
}

const extra: Record<string, Partial<Record<Category, string[]>>> = {
  "popup.advanced-info.close": { [ui]: ["summary-click", "hidden"] },
  "page-ui.fullscreen-mount": {
    [ui]: ["enter", "button-removed", "fullscreen-toast"],
  },
  "page-ui.fullscreen-exit-remount": {
    [ui]: ["exit", "old-host-gone", "body-toast", "button-operable"],
  },
  "page-ui.settings-popover.close": { [ui]: ["hidden", "button-operable"] },
  "page-ui.settings-popover.quick-disable": { [ui]: ["setting-persisted"] },
  "background.terminate.recover-popup": {
    [ui]: [
      "old-document-gone",
      "port-closed",
      "new-document",
      "port-first",
      "settings-restored",
    ],
  },
  "background.terminate.recover-message": {
    [ui]: ["settings-first", "hydration"],
    [stable]: ["no-echo"],
  },
  "recovery.browser-offline-online": {
    [ui]: ["offline", "retry-failed", "error-cleared"],
    [server]: ["identity-reused"],
  },
  "recovery.rejoin-full": {
    [ui]: ["membership-hidden", "local-only"],
    [server]: ["rejected", "identity-reused"],
    [stable]: ["no-early-writes", "backoff"],
  },
  "recovery.server-restart": {
    [ui]: ["maintenance", "fresh-room", "error-cleared"],
    [server]: ["new-process", "redis-retained", "identity-reused"],
  },
  "recovery.tab-reload": { [ui]: ["new-document", "bound-url", "hydration"] },
  "recovery.shared-tab-close": {
    [ui]: [
      "binding-cleared",
      "room-retained",
      "video-retained",
      "explicit-reopen",
      "reclaimed",
    ],
    [server]: ["identity-reused"],
    [stable]: ["no-auto-tab"],
  },
  "admin.auth.restore-retry": {
    [ui]: ["error", "retry-click", "restored"],
    [server]: ["new-me", "same-bearer"],
  },
  "playback.user.hold-fast-forward": {
    [ui]: ["temporary-3x"],
    [server]: ["base-rate"],
    [peer]: ["position-followed"],
    [stable]: ["base-rate-restored"],
  },
  "concurrency.switch-room": { [server]: ["old-frame-pending"] },
  "concurrency.seek-vs-progress": {
    [server]: ["progress-in-flight", "seek-broadcast"],
  },
  "playback.weak.periodic": {
    [stable]: ["owner-no-rewind", "member-no-rewind"],
  },
  "playback.relay.connection-reset": { [server]: ["fresh-first-frame"] },
  "reaper.failed-first-announcement.retry-converge": {
    [stable]: ["idle-convergence"],
  },
  "ownership.first-resync-publish-retry": { [stable]: ["idle-convergence"] },
};

function assertionsFor(key: string, policy: string) {
  const categories = policies.get(policy);
  if (!categories) throw Error("Unknown assertion policy: " + policy);
  const rules: Record<string, Category> = {};
  function add(category: Category, ...names: string[]) {
    for (const name of names) {
      const id = key + "/" + name;
      if (Object.hasOwn(rules, id)) throw Error("Duplicate assertion: " + id);
      rules[id] = category;
    }
  }
  for (const c of categories) add(c, c);
  for (const c of [ui, peer, server, stable] as const)
    add(c, ...(extra[key]?.[c] ?? []));
  if (key.startsWith("popup.server-url.adjust-"))
    add(ui, "input", "refill", "feedback");
  if (key.startsWith("admin.navigation."))
    add(ui, "menu-click", "path", "title", "selected", "page");
  if (key.startsWith("admin.page.rooms.selection."))
    add(ui, "selected-count", "batch-bar");
  if (key.startsWith("admin.page.rooms.sort.")) {
    add(server, "sort-by", "sort-order");
    add(ui, "row-order");
  }
  if (key.startsWith("playback.late-readiness.")) add(stable, "no-stale-write");
  if (key.startsWith("playback.weak.")) {
    add(server, "delayed-frame");
    add(stable, "recovered");
  }
  if (key.startsWith("admin.governance.") && key.endsWith(".cancel")) {
    add(ui, "closed", "reopen-reset");
    add(stable, "no-request", "room-unchanged", "client-unchanged");
  }
  if (key === "admin.governance.batch.result.close") add(stable, "no-repeat");
  const query = key.match(
    /^admin\.page\.(\w+)\.(?:load|refresh|error-retry|auto-refresh\.(?:enable|disable))$/,
  );
  if (query) {
    const category = key.endsWith(".disable") ? stable : server;
    add(category, query[1] + "-query");
    if (query[1] === "rooms") add(category, "detail-query");
    if (query[1] === "overview") add(category, "readyz-query");
  }
  return rules;
}

export function parseCatalog(markdown: string): Operation[] {
  const priorities = new Map<string, string>();
  const rows: Operation[] = [];
  const keys = new Set<string>();
  const section = markdown.split("### 5.1 ")[1]?.split("### 5.2 ")[0];
  if (!section) throw Error("Missing operation table");
  for (const line of section.split("\n")) {
    const [, id, , ranges] = line
      .replaceAll("`", "")
      .split("|")
      .map((s) => s.trim());
    if (id === "P0" || id === "P1") {
      for (const range of ranges.split("、")) {
        const match = range.match(/^REQ-F(\d{3})(?:～REQ-F(\d{3}))?$/);
        if (!match) throw Error("Invalid priority range");
        for (let n = Number(match[1]); n <= Number(match[2] ?? match[1]); n++) {
          const req = "REQ-F" + String(n).padStart(3, "0");
          if (priorities.has(req)) throw Error("Duplicate priority: " + req);
          priorities.set(req, id);
        }
      }
    }
    if (!id?.startsWith("REQ-F")) continue;
    const priority = priorities.get(id);
    if (!priority) throw Error("Missing priority: " + id);
    const [, , expression, policy] = line
      .replaceAll("`", "")
      .split("|")
      .map((s) => s.trim());
    for (const key of expand(expression)) {
      if (keys.has(key)) throw Error("Duplicate operation: " + key);
      keys.add(key);
      const assertions = assertionsFor(key, policy);
      rows.push({
        operationKey: key,
        requirementId: id,
        priority,
        assertionPolicy: policy,
        assertions,
        requiredAssertionKeys: Object.keys(assertions),
        requiredAssertionCategories: [...new Set(Object.values(assertions))],
      });
    }
  }
  if (!rows.length) throw Error("Empty operation table");
  return rows;
}

export function fingerprint(catalog: Operation[]) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        catalog
          .map((r) => [
            r.operationKey,
            r.requirementId,
            r.priority,
            r.assertionPolicy,
          ])
          .sort(),
      ),
    )
    .digest("hex");
}

export const catalog = parseCatalog(
  readFileSync(
    join(
      workspace,
      "docs/design/automated-real-browser-testing-requirements.zh-CN.md",
    ),
    "utf8",
  ),
);
