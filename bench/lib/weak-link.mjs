import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";

export const scenarios = [
  "normal",
  "spike",
  "backlog",
  "sustained",
  "jitter",
  "controls",
];
const jitter = [1500, 20, 870, 130, 1230, 470, 20, 610];

// Only the local server sees this step. The relay and both players keep
// measuring elapsed time on their own monotonic clocks.
export function createSteppedClock(stepMs, offsetMs, clock = performance) {
  let stepAt = Infinity;
  return {
    start(startMs) {
      stepAt = startMs + offsetMs;
    },
    now() {
      const t = clock.now();
      return Math.floor(clock.timeOrigin + t) + (t >= stepAt ? stepMs : 0);
    },
  };
}

// One clock per direction. Holding an earlier frame also holds every later
// frame behind it, even when the requested delay drops to zero.
export function createSchedule(scenario) {
  let release = 0;
  let lastMinute = -1;
  let index = 0;
  return (now, elapsed, affected, playing) => {
    let delay = 20;
    if (affected) {
      const minute = Math.floor(elapsed / 60000);
      if (scenario === "sustained") delay = 1500;
      if (scenario === "jitter") delay = jitter[index++ % jitter.length];
      if (playing && minute !== lastMinute) {
        if (scenario === "spike") delay = 1400;
        if (scenario === "backlog") delay = 5000;
        lastMinute = minute;
      }
    }
    release = Math.max(release, now + delay);
    return release;
  };
}

export async function startRelay(wsUrl, origin) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const timers = new Set();
  const sockets = new Set();
  const trace = [];
  let run;
  let failure;
  server.on("connection", (client, request) => {
    const side = request.url.slice(1);
    if (
      !["a", "b"].includes(side) ||
      !request.headers.origin?.startsWith("chrome-extension://")
    ) {
      client.close();
      return;
    }
    const upstream = new WebSocket(wsUrl, { origin });
    sockets.add(client);
    sockets.add(upstream);
    client.pause();
    upstream.once("open", () => client.resume());
    for (const [from, to, direction] of [
      [client, upstream, "up"],
      [upstream, client, "down"],
    ]) {
      const link = side + "-" + direction;
      let schedule = createSchedule("normal");
      let active;
      let previousPlayback;
      let previousRelayMs;
      const pending = [];
      function flush() {
        while (pending.length) {
          const wait = Math.ceil(pending[0].due - performance.now());
          if (wait > 0) {
            const timer = setTimeout(() => {
              timers.delete(timer);
              flush();
            }, wait);
            timers.add(timer);
            return;
          }
          pending.shift().deliver();
        }
      }
      from.on("error", (error) => {
        failure = error;
      });
      from.once("close", () => {
        sockets.delete(from);
        if (run)
          failure ??= new Error(
            "Connection closed during measurement: " + link,
          );
        to.terminate();
      });
      from.on("message", (data) => {
        if (active !== run) {
          active = run;
          schedule = createSchedule(run?.scenario ?? "normal");
        }
        const now = performance.now();
        const elapsed = run ? now - run.start : 0;
        const message = JSON.parse(data.toString());
        const playback = message.payload?.playback;
        const intervals = {};
        if (direction === "down" && playback) {
          const { relayElapsedMs } = message.payload;
          if (previousRelayMs !== undefined && relayElapsedMs !== undefined) {
            intervals.relayMs = relayElapsedMs - previousRelayMs;
          }
          previousRelayMs = relayElapsedMs;
          if (previousPlayback) {
            intervals.serverMs =
              playback.serverTime - previousPlayback.serverTime;
            intervals.mediaMs = Math.round(
              ((playback.currentTime - previousPlayback.currentTime) * 1000) /
                playback.playbackRate,
            );
          }
          previousPlayback = playback;
        }
        const affected =
          run &&
          elapsed < run.duration &&
          (run.link === link || run.link === side);
        const due = schedule(
          now,
          elapsed,
          affected,
          playback?.playState === "playing",
        );
        pending.push({
          due,
          deliver() {
            if (to.readyState !== WebSocket.OPEN) return;
            to.send(data, { binary: false });
            if (run && now >= run.start)
              trace.push({
                atMs: Math.round(elapsed),
                link,
                type: message.type,
                seq: playback?.seq,
                position: playback?.currentTime,
                ...intervals,
                delayMs: Math.round(performance.now() - now),
              });
          },
        });
        if (pending.length === 1) flush();
      });
    }
  });
  return {
    url: "ws://127.0.0.1:" + server.address().port,
    start(config) {
      run = config;
    },
    finish() {
      run = undefined;
      if (failure) throw failure;
      return trace;
    },
    async close() {
      run = undefined;
      for (const timer of timers) clearTimeout(timer);
      for (const socket of sockets) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
