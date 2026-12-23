import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type { Request, Response, Route } from "playwright-core";
import { launch } from "../../../bench/spike/browser.mjs";
import { dispose, until } from "../../../bench/spike/runtime.mjs";
import type { Diagnostics } from "./artifacts.js";
import type { Run } from "./run.js";
import type { AdminServerOptions, prepareAdminServer } from "./admin-server.js";

type AdminService = Awaited<ReturnType<typeof prepareAdminServer>>;
type Disposer = () => void | Promise<void>;

export type BearerClass = "none" | "same" | "different";

/**
 * Sanitized request record. Raw headers, bodies and bearer values are never
 * retained; `bearer` is a comparison result against the session's own token.
 */
export type AdminRequest = {
  seq: number;
  method: string;
  path: string;
  search: Record<string, string>;
  resourceType: string;
  at: number;
  bearer: BearerClass;
  status?: number;
  settledAt?: number;
  ok?: boolean;
  failure?: string;
  identity?: { username: string; role: string };
  loginAdmin?: { username: string; role: string };
};

type FailureRule = {
  match: (url: URL) => boolean;
  remaining: number;
  mode: "status" | "abort";
  status: number;
};

type HoldRule = {
  match: (url: URL) => boolean;
  remaining: number;
  run: (route: Route) => Promise<void>;
};

/** Absence checks use started requests, including ones that have not settled. */
export function startedRequests(
  records: readonly AdminRequest[],
  mark: number,
  predicate: (request: AdminRequest) => boolean,
) {
  return records.slice(mark).filter(predicate);
}

function matcherFor(pattern: string | RegExp | ((url: URL) => boolean)) {
  if (typeof pattern === "function") return pattern;
  if (pattern instanceof RegExp)
    return (url: URL) => pattern.test(url.pathname + url.search);
  return (url: URL) => url.pathname === pattern;
}

export type AdminSession = Awaited<ReturnType<typeof launchAdminSession>>;

/**
 * Opens the built admin UI in an isolated Chromium profile. The context is
 * always sensitive: no raw trace/HAR/network body is captured.
 */
export async function launchAdminSession(
  run: Run,
  output: Diagnostics,
  service: AdminService,
  metadata?: Record<string, unknown>,
) {
  const clean: Disposer[] = [];
  const home = await mkdtemp(join(run.runtime, "admin-"));
  const { context } = await launch(home, undefined, undefined, false, clean);
  run.defer(() => dispose(clean));
  await output.watch(context, "admin");
  const page = context.pages()[0] ?? (await context.newPage());
  await page.setViewportSize({ width: 1440, height: 1000 });
  page.setDefaultTimeout(10_000);
  const origin = new URL(service.httpUrl).origin;
  if (metadata) {
    const version = context.browser()?.version();
    if (version) {
      metadata.adminBrowser = version;
      metadata.browser ??= version;
    }
    metadata.adminOrigin = origin;
    metadata.origins ??= [];
    metadata.port ??= new URL(service.httpUrl).port;
  }
  const requests: AdminRequest[] = [];
  const pending = new Map<Request, AdminRequest>();
  const rules: FailureRule[] = [];
  const holds: HoldRule[] = [];
  let token = "";
  let seq = 0;

  await page.route(
    (url) => url.origin === origin,
    async (route) => {
      const url = new URL(route.request().url());
      const hold = holds.find(
        (candidate) => candidate.remaining > 0 && candidate.match(url),
      );
      if (hold) {
        hold.remaining--;
        return hold.run(route);
      }
      const rule = rules.find(
        (candidate) => candidate.remaining > 0 && candidate.match(url),
      );
      if (!rule) return route.continue();
      rule.remaining--;
      if (rule.mode === "abort") return route.abort("failed");
      return route.fulfill({
        status: rule.status,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "e2e_injected", message: "Injected failure" },
        }),
      });
    },
  );

  context.on("request", (request) => {
    let url: URL;
    try {
      url = new URL(request.url());
    } catch {
      return;
    }
    if (url.origin !== origin) return;
    const header = request.headers()["authorization"];
    const bearer: BearerClass = !header
      ? "none"
      : token && header === "Bearer " + token
        ? "same"
        : "different";
    const search: Record<string, string> = {};
    for (const [key, value] of url.searchParams) search[key] = value;
    const record: AdminRequest = {
      seq: seq++,
      method: request.method(),
      path: url.pathname,
      search,
      resourceType: request.resourceType(),
      at: performance.now(),
      bearer,
    };
    requests.push(record);
    pending.set(request, record);
  });

  context.on("response", (response: Response) => {
    const record = pending.get(response.request());
    if (!record) return;
    record.status = response.status();
    record.settledAt = performance.now();
    record.ok = response.status() >= 200 && response.status() < 300;
    const path = record.path;
    if (
      record.ok &&
      (path === "/api/admin/auth/login" || path === "/api/admin/me")
    ) {
      void response
        .json()
        .then((payload: unknown) => {
          const envelope = payload as {
            ok?: boolean;
            data?: Record<string, unknown>;
          };
          if (envelope?.ok !== true || !envelope.data) return;
          if (path === "/api/admin/auth/login") {
            const next = envelope.data.token;
            if (typeof next === "string" && next) {
              token = next;
              output.register(next);
            }
            const admin = envelope.data.admin as
              { username?: unknown; role?: unknown } | undefined;
            if (
              typeof admin?.username === "string" &&
              typeof admin.role === "string"
            )
              record.loginAdmin = {
                username: admin.username,
                role: admin.role,
              };
          } else {
            const data = envelope.data;
            if (
              typeof data.username === "string" &&
              typeof data.role === "string"
            )
              record.identity = { username: data.username, role: data.role };
          }
        })
        .catch(() => undefined);
    }
  });

  context.on("requestfailed", (request) => {
    const record = pending.get(request);
    if (!record) return;
    const reason = request.failure()?.errorText ?? "failed";
    record.settledAt = performance.now();
    record.failure = /abort/i.test(reason) ? "aborted" : "network";
  });

  return {
    context,
    page,
    requests,
    /** In-memory only; never serialize this value. */
    get token() {
      return token;
    },
    async readyToken(timeout = 5000) {
      return until(() => token || false, "admin bearer captured", timeout);
    },
    mark() {
      return requests.length;
    },
    since(mark: number) {
      return requests.slice(mark);
    },
    /** All matching requests started after mark, settled or still in flight. */
    started(mark: number, predicate: (request: AdminRequest) => boolean) {
      return startedRequests(requests, mark, predicate);
    },
    /**
     * Captures the next matching response immediately, then holds delivery
     * until release() is called. The stale payload is fulfilled unchanged.
     */
    holdNext(pattern: string | RegExp | ((url: URL) => boolean)) {
      let capturedResolve!: () => void;
      let releaseResolve!: () => void;
      const captured = new Promise<void>((resolve) => {
        capturedResolve = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      holds.push({
        match: matcherFor(pattern),
        remaining: 1,
        run: async (route) => {
          const response = await route.fetch();
          capturedResolve();
          await gate;
          await route.fulfill({ response });
        },
      });
      return { captured, release: () => releaseResolve() };
    },
    /** Number of page requests matching the predicate that have settled. */
    settled(mark: number, predicate: (request: AdminRequest) => boolean) {
      return requests
        .slice(mark)
        .filter(
          (request) =>
            predicate(request) &&
            (request.status !== undefined || request.failure !== undefined),
        );
    },
    async waitFor(
      mark: number,
      predicate: (request: AdminRequest) => boolean,
      label: string,
      timeout = 6000,
    ) {
      return until(
        () => requests.slice(mark).find((request) => predicate(request)),
        label,
        timeout,
      );
    },
    /**
     * Makes the next `count` matching requests fail without reaching the
     * server. Used for error-retry paths; the route never fabricates success.
     */
    failNext(
      pattern: string | RegExp | ((url: URL) => boolean),
      count = 1,
      options: { mode?: "status" | "abort"; status?: number } = {},
    ) {
      rules.push({
        match: matcherFor(pattern),
        remaining: count,
        mode: options.mode ?? "status",
        status: options.status ?? 503,
      });
    },
    async open(path = "") {
      await page.goto(service.adminUrl + path, {
        waitUntil: "domcontentloaded",
      });
    },
    async close() {
      await context.close();
    },
  };
}

export type AdminSessionOptions = AdminServerOptions;
