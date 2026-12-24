import { videos } from "./site.js";
import { routedVideo } from "./routes.js";
import { createHash } from "node:crypto";
import {
  readFile,
  writeFile,
  lstat,
  realpath,
  readdir,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { isUtf8 } from "node:buffer";
import { unzipSync } from "fflate";
import type { BrowserContext, Page } from "playwright-core";
import type { Run } from "./run.js";

const maxSize = 16 * 1024 * 1024;
const headers =
  /["'](?:authorization|cookie|set-cookie)["']|\b(?:authorization|cookie|set-cookie)\b["']?\s*[:=]|\bbearer\s+\S+|\b[A-Z0-9]{6}:[\w-]{12,}/i;
function reject(): never {
  throw Error("Blocked unsafe diagnostic material");
}

export function scan(
  name: string,
  data: Uint8Array,
  secrets: readonly string[],
) {
  const raw = Buffer.from(data);
  if (
    raw.length > maxSize ||
    headers.test(name) ||
    secrets.some(
      (secret) => secret && (name.includes(secret) || raw.includes(secret)),
    )
  )
    reject();
  if (name.endsWith(".zip")) {
    if (raw.readUInt32LE(0) !== 0x04034b50) reject();
    let bytes = 0;
    const names = new Set<string>();
    const files = unzipSync(raw, {
      filter: (entry) => {
        bytes += entry.originalSize;
        if (
          bytes > maxSize ||
          names.size >= 200 ||
          names.has(entry.name) ||
          entry.name.includes("..") ||
          entry.name.startsWith("/") ||
          entry.name.endsWith(".zip")
        )
          reject();
        names.add(entry.name);
        return true;
      },
    });
    if (
      !names.size ||
      !Object.keys(files).some(
        (file) => file.endsWith(".trace") && files[file].length > 0,
      )
    )
      reject();
    for (const entry of names) scan(entry, files[entry], secrets);
    return;
  }
  if (!isUtf8(raw) || headers.test(raw.toString("utf8"))) reject();
  function checkJson(value: string) {
    const json = JSON.stringify(JSON.parse(value));
    if (headers.test(json) || secrets.some((s) => s && json.includes(s)))
      reject();
  }
  if (name.endsWith(".json") || name.endsWith(".har"))
    checkJson(raw.toString("utf8"));
  if (/\.(trace|network|ndjson)$/.test(name)) {
    for (const line of raw.toString("utf8").split("\n"))
      if (line) checkJson(line);
  }
}

export function digest(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}
// Persist route families only. Never copy query strings or room identifiers.
export function pageTag(raw: string) {
  const url = URL.parse(raw);
  if (!url) return;
  if (url.protocol === "chrome-extension:" && url.pathname === "/popup.html")
    return "popup";
  if (url.hostname === "127.0.0.1") {
    const target =
      /^\/admin-next\/(login|overview|rooms|events|audit-logs|config|announcement)(?:\/|$)/.exec(
        url.pathname,
      );
    return target?.[1];
  }
  if (url.origin === "https://www.bilibili.com")
    return (
      routedVideo(raw, videos)?.kind ??
      (url.pathname.startsWith("/video/") ? "video" : undefined)
    );
}

export class Diagnostics {
  private readonly pages = new Set<string>();
  noteFirefox(
    role: "owner" | "member",
    logs: readonly ("javascript-error" | "console-error" | "console")[],
  ) {
    for (const type of logs) this.messages.push({ role, type });
  }
  notePopup() {
    this.pages.add("popup");
  }
  get firstFailedStep() {
    return this.steps.find((step) => !step.passed)?.name;
  }
  failureStage: "artifact" | "scan" = "artifact";
  readonly verifiedDigests: Record<string, string> = {};
  private files = new Set<string>();
  private pageCrashed = false;
  get crashed() {
    return this.pageCrashed;
  }
  private secrets = new Set<string>();
  private steps: {
    name: string;
    start: number;
    end: number;
    passed: boolean;
    operationExecutionId: string | null;
  }[] = [];
  private messages: { role: string; type: string }[] = [];
  private captures = new Map<string, Buffer>();
  constructor(
    readonly run: Run,
    readonly sensitive: boolean,
  ) {}
  register(secret: string) {
    if (secret) this.secrets.add(secret);
  }
  async step<T>(
    name: string,
    work: () => Promise<T>,
    operationExecutionId: string | null = null,
  ) {
    const start = performance.now();
    let passed = false;
    try {
      const result = await work();
      passed = true;
      return result;
    } finally {
      this.steps.push({
        name,
        start,
        end: performance.now(),
        passed,
        operationExecutionId,
      });
    }
  }
  private path(name: string) {
    if (!/^[a-z0-9-]+\.(?:json|md|zip|ndjson|png)$/.test(name)) reject();
    this.files.add(name);
    return join(this.run.artifacts, name);
  }
  async watch(context: BrowserContext, role: string) {
    const watchPage = (page: Page) => {
      const visit = (raw: string) => {
        const tag = pageTag(raw);
        if (tag) this.pages.add(tag);
      };
      visit(page.url());
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) visit(frame.url());
      });
      page.once("crash", () => {
        this.pageCrashed = true;
        this.messages.push({ role, type: "crash" });
      });
    };
    context.pages().forEach(watchPage);
    context.on("page", watchPage);
    // Never record console arguments. They may contain credentials even on a failed join.
    if (context.serviceWorkers().length)
      this.messages.push({ role, type: "worker-present" });
    context.on("console", (message) =>
      this.messages.push({ role, type: message.type() }),
    );
    context.on("weberror", () =>
      this.messages.push({ role, type: "page-error" }),
    );
    context.on("serviceworker", () =>
      this.messages.push({ role, type: "worker-start" }),
    );
    if (!this.sensitive)
      await context.tracing.start({
        screenshots: false,
        snapshots: false,
        sources: false,
      });
    this.run.defer(async () => {
      if (!this.sensitive)
        await context.tracing.stop({ path: this.path(role + "-trace.zip") });
    });
  }
  async capturePair(owner: Page, member: Page) {
    const results = await Promise.allSettled([
      this.capture(owner, "owner"),
      this.capture(member, "member"),
    ]);
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  }

  async capture(page: Page, role: string) {
    // Capture only known local fixtures. Treat arbitrary document contents as sensitive.
    const mask = this.sensitive
      ? [
          "input",
          "textarea",
          "[data-private]",
          "#debug-logs",
          "#room-status",
          "#member-list",
          "[contenteditable]",
        ]
      : [];
    const image = await page.screenshot({
      mask: mask.map((s) => page.locator(s)),
      type: "png",
      timeout: 4000,
    });
    await this.storeMasked(role, image);
  }

  async storeMasked(role: string, image: Buffer) {
    if (!image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")))
      reject();
    const name = role + "-masked.png";
    this.captures.set(name, image);
    await writeFile(this.path(name), image, { flag: "wx" });
  }
  verifyMask(first: string, second: string) {
    const a = this.captures.get(first + "-masked.png");
    const b = this.captures.get(second + "-masked.png");
    if (!a || !b || !a.equals(b)) reject();
  }
  async json(name: string, value: unknown) {
    await writeFile(this.path(name + ".json"), JSON.stringify(value, null, 2), {
      flag: "wx",
    });
  }
  async finish(ok: boolean, metadata: Record<string, unknown>) {
    const dir = this.run.artifacts;
    if ((await realpath(dir)) !== dir) reject();

    try {
      await this.json("metadata", {
        ...metadata,
        pages: [...this.pages].sort(),
        runId: this.run.id,
        sensitive: this.sensitive,
        ok,
      });
      await this.json("steps", this.steps);
      await this.json("console", this.messages);
      await writeFile(
        this.path("summary.md"),
        ok ? "Scenario checks passed\n" : "Scenario checks failed\n",
        { flag: "wx" },
      );
      const entries = await readdir(dir);
      this.failureStage = "scan";
      for (const name of entries) {
        const path = join(dir, name);
        const info = await lstat(path);
        if (
          !this.files.has(name) ||
          !info.isFile() ||
          info.nlink !== 1 ||
          info.size > maxSize
        )
          reject();

        const data = await readFile(path);
        if (name.endsWith(".png")) {
          if (!this.captures.get(name)?.equals(data)) reject();
        } else scan(name, data, [...this.secrets]);
        this.verifiedDigests[name] = digest(data);
      }
      if (entries.length !== this.files.size) reject();
      return entries;
    } catch {
      // No unapproved file may survive in the output list.
      for (const name of await readdir(dir)) {
        const path = join(dir, name);
        if (!(await lstat(path)).isDirectory()) await unlink(path);
      }
      await writeFile(
        join(dir, "summary.md"),
        "Diagnostic validation failed. Do not upload this run.\n",
        { flag: "wx" },
      );
      throw Error(
        this.failureStage === "scan"
          ? "Blocked unsafe diagnostic material"
          : "Diagnostic generation failed",
      );
    }
  }
}
