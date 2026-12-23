import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import {
  createSyncServer,
  getDefaultPersistenceConfig,
  getDefaultSecurityConfig,
  type AdminConfig,
  type SecurityConfig,
} from "../../../server/src/app.js";
import type { AdminRole } from "../../../server/src/admin/types.js";
import { dispose, listen } from "../../../bench/spike/runtime.mjs";
import type { Diagnostics } from "./artifacts.js";
import type { Run } from "./run.js";

type Disposer = () => void | Promise<void>;

export type AdminServerOptions = {
  role?: AdminRole;
  username?: string;
  password?: string;
  sessionTtlMs?: number;
  now?: () => number;
  /** Tests may shorten the node's announcement poll so a real poll is observable. */
  announcementPollIntervalMs?: number;
  rateLimits?: Partial<SecurityConfig["rateLimits"]>;
  maxConnectionsPerIp?: number;
  connectionAttemptsPerMinute?: number;
  emptyRoomTtlMs?: number;
  roomCleanupIntervalMs?: number;
};

/**
 * Starts the real sync server with a generated in-memory administrator and
 * the built admin UI. Credentials never leave this process: the password is
 * registered as a secret so an accidental artifact leak fails validation.
 */
export async function prepareAdminServer(
  run: Run,
  output: Diagnostics,
  options: AdminServerOptions = {},
) {
  const role = options.role ?? "admin";
  const username = options.username ?? "e2e-admin";
  const password = options.password ?? randomBytes(24).toString("base64url");
  output.register(password);
  const clean: Disposer[] = [];
  let closing: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  let sinkRequests = 0;
  const sink = createServer((_request, response) => {
    sinkRequests++;
    response.writeHead(503).end();
  });
  const bootstrap = "ws://127.0.0.1:" + (await listen(sink, clean)) + "/";
  const close = () =>
    (closing ??= (async () => {
      await starting?.catch(() => undefined);
      await dispose(clean);
    })());
  run.defer(close);

  const adminConfig: AdminConfig = {
    username,
    passwordHash:
      "sha256:" + createHash("sha256").update(password).digest("hex"),
    sessionSecret: randomUUID(),
    sessionTtlMs: options.sessionTtlMs ?? 300_000,
    role,
    sessionStoreProvider: "memory",
    eventStoreProvider: "memory",
    auditStoreProvider: "memory",
  };

  async function start(origins: string[] = []) {
    if (closing || starting) throw Error("Invalid admin server lifecycle");
    if (
      !origins.every((origin) =>
        /^chrome-extension:\/\/[a-p]{32}$/.test(origin),
      )
    )
      throw Error("Expected Chromium origins");
    const defaults = getDefaultSecurityConfig();
    starting = (async () => {
      const server = await createSyncServer(
        {
          ...defaults,
          allowedOrigins: [...new Set(origins)],
          rateLimits: { ...defaults.rateLimits, ...options.rateLimits },
          ...(options.maxConnectionsPerIp !== undefined
            ? { maxConnectionsPerIp: options.maxConnectionsPerIp }
            : {}),
          ...(options.connectionAttemptsPerMinute !== undefined
            ? {
                connectionAttemptsPerMinute:
                  options.connectionAttemptsPerMinute,
              }
            : {}),
        },
        {
          ...getDefaultPersistenceConfig(),
          ...(options.emptyRoomTtlMs !== undefined
            ? { emptyRoomTtlMs: options.emptyRoomTtlMs }
            : {}),
          ...(options.roomCleanupIntervalMs !== undefined
            ? { roomCleanupIntervalMs: options.roomCleanupIntervalMs }
            : {}),
        },
        {
          now: options.now,
          serviceVersion: "0.0.0-e2e",
          adminConfig,
          announcementPollIntervalMs: options.announcementPollIntervalMs,
          // Use the server's own structured logger so its event store is
          // populated exactly as in production; stdout stays quiet.
          logLevel: "error",
        },
      );
      clean.push(async () => {
        const failures = await server.close();
        if (failures.length)
          throw new AggregateError(failures, "Admin server shutdown failed");
      });
      const port = await listen(server.httpServer);
      const httpUrl = "http://127.0.0.1:" + port;
      Object.assign(service, {
        wsUrl: "ws://127.0.0.1:" + port,
        httpUrl,
        adminUrl: httpUrl + "/admin-next/",
        apiUrl: httpUrl + "/api/admin/",
      });
    })();
    await starting;
    return service;
  }

  const service = {
    bootstrap,
    username,
    password,
    role,
    wsUrl: "",
    httpUrl: "",
    adminUrl: "",
    apiUrl: "",
    start,
    close,
    /** Fixture API login for seeding/inspection; never UI-login evidence. */
    async apiLogin() {
      const response = await fetch(service.httpUrl + "/api/admin/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: service.httpUrl,
        },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(3000),
      });
      const payload = (await response.json()) as {
        ok?: boolean;
        data?: { token?: string };
      };
      if (response.status !== 200 || !payload.data?.token)
        throw Error("Fixture API login failed: " + response.status);
      output.register(payload.data.token);
      return payload.data.token;
    },
    async api(
      token: string,
      path: string,
      init: { method?: "GET" | "POST"; body?: unknown } = {},
    ) {
      const response = await fetch(service.httpUrl + "/api/admin/" + path, {
        method: init.method ?? "GET",
        headers: {
          origin: service.httpUrl,
          authorization: "Bearer " + token,
          ...(init.body !== undefined
            ? { "content-type": "application/json" }
            : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(5000),
      });
      const payload = (await response.json().catch(() => null)) as {
        ok?: boolean;
        data?: unknown;
        error?: { code?: string; message?: string };
      } | null;
      return {
        status: response.status,
        data: payload?.data as Record<string, unknown> | undefined,
        error: payload?.error,
      };
    },
    /**
     * Reads the server's structured event store through the public admin API
     * and returns only allowlisted, non-sensitive fields for artifacts.
     */
    async collectEvents() {
      if (!service.httpUrl) return [];
      try {
        const token = await service.apiLogin();
        const collected: Array<{
          event: string;
          timestamp: string;
          roomCode: string | null;
          result: string | null;
        }> = [];
        for (let page = 1; page <= 10; page++) {
          const result = await service.api(
            token,
            "events?includeSystem=true&pageSize=100&page=" + page,
          );
          if (result.status !== 200 || !result.data) break;
          const items = result.data.items;
          const total = result.data.total;
          if (!Array.isArray(items)) break;
          for (const item of items) {
            if (typeof item !== "object" || item === null) continue;
            const record = item as Record<string, unknown>;
            if (typeof record.event !== "string") continue;
            collected.push({
              event: record.event,
              timestamp:
                typeof record.timestamp === "string" ? record.timestamp : "",
              roomCode:
                typeof record.roomCode === "string" ? record.roomCode : null,
              result: typeof record.result === "string" ? record.result : null,
            });
          }
          if (
            typeof total !== "number" ||
            items.length === 0 ||
            collected.length >= total
          )
            break;
        }
        return collected;
      } catch {
        return [];
      }
    },
    get unexpectedRequests() {
      return sinkRequests;
    },
  };
  return service;
}
