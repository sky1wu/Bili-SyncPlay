import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { bounded, until } from "../../../bench/spike/runtime.mjs";
import { redisRuntime } from "./redis.js";
import type { Launch } from "./node-child.js";
import { video, type Lab } from "./lab.js";

export async function node(
  l: Lab,
  instanceId: string,
  store?: Launch["store"],
  port = 0,
) {
  const child = fork(new URL("./node-child.ts", import.meta.url), [], {
    execArgv: ["--import", "tsx"],
    env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  let ended = false,
    armed = false,
    listener = 0;
  const attempts: { attempt: number; seats: number; primaryPurged: boolean }[] =
    [];
  const stop = async (crash = false) => {
    if (ended) return;
    ended = true;
    try {
      if (crash) child.kill("SIGKILL");
      else if (child.connected) child.send("stop");
      const [code, signal] = await bounded(exited, "server shutdown", 11000);
      if (crash) assert.equal(signal, "SIGKILL");
      else assert.equal(code, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await bounded(exited, "forced shutdown", 2000);
      }
    }
  };
  l.run.defer(() => stop());
  child.on(
    "message",
    (message: {
      port: number;
      armed: boolean;
      attempt: number;
      seats: number;
      primaryPurged: boolean;
    }) => {
      if (message.port) listener = message.port;
      if (message.armed) armed = true;
      if (message.attempt)
        attempts.push({
          attempt: message.attempt,
          seats: message.seats,
          primaryPurged: message.primaryPurged,
        });
    },
  );
  const options: Launch = {
    instanceId,
    port,
    store,
    origins: [l.owner.origin, l.member.origin],
  };
  child.send(options);
  await until(() => {
    assert.equal(child.exitCode, null, "server exited");
    return listener;
  }, "listening");
  l.observations[instanceId] = { pid: child.pid, port: listener, attempts };
  return {
    stop,
    pid: child.pid,
    port: listener,
    url: "ws://127.0.0.1:" + listener,
    attempts,
    async arm() {
      child.send("arm");
      await until(() => armed, "armed first refusal");
    },
  };
}

export async function cluster(l: Lab, mode: "memory" | "redis" | "pair") {
  const store =
    mode === "memory"
      ? undefined
      : await redisRuntime(l.run, process.env.REDIS_URL);
  if (store) {
    l.output.register(store.url);
    l.metadata.redis = store.mode;
  }
  const a = await node(l, "primary", store);
  const b = mode === "pair" ? await node(l, "secondary", store) : a;
  l.links.owner.backend = a.url;
  l.links.member.backend = b.url;
  await l.player.open(video);
  const p = await l.configure(l.owner);
  await p.create();
  await l.owner.context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const invite = await p.copyInvite();
  l.output.register(invite);
  l.output.register(invite.split(":")[1]);
  await p.close();
  const q = await l.configure(l.member);
  await q.join(invite);
  await until(
    async () => (await q.view()).members.length === 2,
    "cluster join",
  );
  await q.close();
  await l.share();
  const original = l.links.member.packets.find(
    (f) => f.type === "room:joined",
  )?.id;
  const owner = l.links.owner.packets.find(
    (f) => f.type === "room:created",
  )?.id;
  assert.ok(original && owner && owner !== original);
  return { a, b, store, original, owner };
}
