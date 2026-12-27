import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { once } from "node:events";
import { execFileSync } from "node:child_process";

export async function bounded(work, label, ms) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("Timed out: " + label)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function until(read, label, timeout = 10000) {
  const end = performance.now() + timeout;
  do {
    const result = await bounded(
      read(),
      label,
      Math.max(1, end - performance.now()),
    );
    if (result) return result;
    await sleep(40);
  } while (performance.now() < end);
  throw Error("Timed out: " + label);
}

export function command(file, args, options = {}) {
  return execFileSync(file, args, {
    timeout: 30000,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
}

export async function listen(server, clean) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  if (clean)
    clean.push(
      () =>
        new Promise((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeAllConnections?.();
        }),
    );
  return port;
}

export async function dispose(clean, timeout = 15000) {
  const failed = [];
  for (const fn of clean.reverse()) {
    try {
      await bounded(fn(), "cleanup", timeout);
    } catch (error) {
      failed.push(error);
    }
  }
  if (failed.length) throw new AggregateError(failed, "Cleanup failed");
}

export function sourceLine(source, needle) {
  const lines = source.split("\n");
  const line = lines.findIndex((s) => s.includes(needle));
  assert.ok(
    line >= 0 && line === lines.findLastIndex((s) => s.includes(needle)),
    "Expected one production observation point: " + needle,
  );
  return line;
}

// Observe the successful read itself. The condition guarding it can change
// spelling or span several lines without changing what the test must prove.
export function contentObservationLines(source) {
  return {
    send: sourceLine(
      source,
      "return await chrome.runtime.sendMessage(message)",
    ),
    hydrated: sourceLine(source, "Hydrate room state success for "),
  };
}

export function validateRestart({
  target,
  current,
  previous,
  fresh,
  first,
  stopped,
  cleared,
}) {
  assert.ok(target && current === target, "unexpected worker target");
  assert.ok(
    previous.id && fresh.id && previous.id !== fresh.id && cleared,
    "worker context was reused",
  );
  assert.ok(
    first.at >= stopped && fresh.at >= first.at,
    "worker restarted before trigger",
  );
  return {
    target,
    old: previous.id,
    next: fresh.id,
    first: first.label,
    firstMs: Math.round(first.at - stopped),
    newContextMs: Math.round(fresh.at - stopped),
  };
}
