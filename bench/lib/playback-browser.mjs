import { execFileSync } from "node:child_process";
import { cp, mkdir, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";

/** @import { PopupToBackgroundMessage } from "../../extension/src/shared/messages" */
/** @typedef {Extract<PopupToBackgroundMessage, { type: "popup:share-current-video" }>} ShareRequest */

const videoUrl = "https://www.bilibili.com/video/BV1xx411c7mD/";
const fixture = `<!doctype html><title>Local Sync Test</title>
<div class="bpx-player-container">
<video muted playsinline preload="auto"></video>
<button id="toggle" onclick="const v=document.querySelector('video'); v.paused?v.play():v.pause()">Play / pause</button>
<button id="seek" onclick="document.querySelector('video').currentTime+=5">Seek</button>
<button id="rate" onclick="document.querySelector('video').playbackRate=1.5">Rate</button>
</div>`;

// Build in a disposable directory beneath the workspace so module resolution
// uses the installed dependencies. Never replace a developer's unpacked build.
/** @param {{root?: string, target?: string, prepare?: (dir: string) => Promise<() => Promise<void>>}} [options] */
export async function buildIsolatedExtension(dir, url, ref, options = {}) {
  const { root = process.cwd(), target = "chrome", prepare } = options;
  await mkdir(path.join(dir, "scripts"), { recursive: true });
  for (const file of [
    "scripts/target-browser.mjs",
    "package.json",
    "extension/scripts",
    "extension/public",
  ]) {
    await cp(path.join(root, file), path.join(dir, file), { recursive: true });
  }
  if (ref) {
    const archive = execFileSync("git", ["archive", ref, "extension/src"], {
      maxBuffer: 32 * 1024 * 1024,
    });
    execFileSync("tar", ["-xf", "-", "-C", dir], { input: archive });
  } else {
    await cp(
      path.join(root, "extension/src"),
      path.join(dir, "extension/src"),
      {
        recursive: true,
      },
    );
  }
  const restore = await prepare?.(dir);
  try {
    execFileSync(
      process.execPath,
      ["extension/scripts/build.mjs", "--target=" + target],
      {
        cwd: dir,
        env: {
          ...process.env,
          BILI_SYNCPLAY_DEFAULT_SERVER_URL: url,
          BILI_SYNCPLAY_EXTENSION_KEY: "",
        },
      },
    );
  } finally {
    await restore?.();
  }
  return path.join(
    dir,
    "extension",
    target === "firefox" ? "dist-firefox" : "dist",
  );
}

export async function buildExtension(dir, ref, url) {
  const dist = await buildIsolatedExtension(dir, url + "/a", ref);
  await writeFile(
    path.join(dist, "driver.html"),
    "<!doctype html><title>Local benchmark</title>",
  );
  return dist;
}

// Generate a seekable VP8 clip with a moving timecode using Playwright's FFmpeg.
export async function makeClip(page, dir, seconds) {
  const frames = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 180;
    const ctx = canvas.getContext("2d");
    ctx.font = "36px monospace";
    return Array.from({ length: 50 }, (_, i) => {
      ctx.fillStyle = "#102138";
      ctx.fillRect(0, 0, 320, 180);
      ctx.fillStyle = "#79f1ce";
      ctx.fillRect(i * 6, 145, 20, 10);
      ctx.fillText((i / 5).toFixed(1) + " s", 90, 100);
      return canvas.toDataURL("image/jpeg").split(",")[1];
    });
  });
  const cache = path.dirname(
    path.dirname(path.dirname(chromium.executablePath())),
  );
  const ffmpegDir = (await readdir(cache)).find((name) =>
    name.startsWith("ffmpeg-"),
  );
  const ffmpeg =
    process.env.FFMPEG_PATH ||
    (ffmpegDir ? path.join(cache, ffmpegDir, "ffmpeg-linux") : "ffmpeg");
  const clip = path.join(dir, "clip.webm");
  const cycle = Buffer.concat(frames.map((f) => Buffer.from(f, "base64")));
  execFileSync(
    ffmpeg,
    [
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-r",
      "5",
      "-vcodec",
      "mjpeg",
      "-i",
      "pipe:0",
      "-c:v",
      "libvpx",
      "-g",
      "5",
      "-y",
      clip,
    ],
    { input: Buffer.concat(Array(Math.ceil(seconds / 10)).fill(cycle)) },
  );
  return clip;
}

export async function waitUntil(read, ready, description) {
  const until = performance.now() + 10000;
  do {
    const value = await read();
    if (ready(value)) return value;
    if (value?.error) throw Error(description + ": " + value.error);
    await sleep(100);
  } while (performance.now() < until);
  throw Error("Timed out: " + description);
}

export async function openPlayer(profile, dist, serverUrl, getClip, cleanup) {
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: "chromium",
    args: [
      "--disable-extensions-except=" + dist,
      "--load-extension=" + dist,
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    ],
  });
  cleanup.push(() => context.close());
  context.setDefaultTimeout(10000);
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const driver = context.pages()[0];
  await driver.goto(
    "chrome-extension://" + new URL(worker.url()).host + "/driver.html",
  );
  const send = (type, payload = {}) =>
    driver.evaluate((msg) => chrome.runtime.sendMessage(msg), {
      type: "popup:" + type,
      ...payload,
    });
  const state = async () => (await send("get-state")).payload;
  await waitUntil(state, (s) => s?.serverUrl, "extension bootstrap");
  await send("set-server-url", { serverUrl });
  await waitUntil(state, (s) => s?.serverUrl === serverUrl, "relay assignment");
  const page = await context.newPage();
  const clip = await getClip(page);
  await context.route("https://www.bilibili.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: fixture }),
  );
  await page.goto(videoUrl);
  await page.evaluate((base64) => {
    const v = document.querySelector("video");
    v.src = URL.createObjectURL(
      new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], {
        type: "video/webm",
      }),
    );
    v.currentTime = 5;
  }, clip);
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return v.readyState >= 3 && !v.seeking;
  });
  await waitUntil(
    () => send("get-active-video"),
    (s) => s.ok,
    "content script ready",
  );
  return { page, send, state };
}

export async function connectPair(a, b) {
  await a.send("create-room");
  const { roomCode, joinToken } = await waitUntil(
    a.state,
    (s) => s.roomCode && s.joinToken,
    "room creation",
  );
  await b.send("join-room", { roomCode, joinToken });
  await waitUntil(b.state, (s) => s.roomCode === roomCode, "join");
  // room:joined can precede the first snapshot. Confirm what the owner
  // sees now and let the background reject any change during its tab read.
  const { roomState } = await waitUntil(
    a.state,
    (s) => s.roomCode === roomCode && s.roomState?.roomCode === roomCode,
    "owner room snapshot",
  );
  const active = await a.send("get-active-video");
  const videoUrl = active?.payload?.video?.url;
  if (!active?.ok || !videoUrl)
    throw Error(active?.error ?? "Cannot read the owner's active video");
  /** @satisfies {Omit<ShareRequest, "type">} */
  const payload = {
    confirmation: {
      roomCode,
      previousUrl: roomState.sharedVideo?.url ?? null,
      videoUrl,
    },
  };
  const share = await a.send("share-current-video", payload);
  if (!share.ok) throw Error(share.error);
  await waitUntil(
    b.state,
    (s) =>
      s.roomState?.roomCode === roomCode &&
      s.roomState.sharedVideo?.url === videoUrl,
    "shared video",
  );
  await sleep(1000);
  await a.page.click("#toggle");
  for (const { page } of [a, b]) {
    await page.waitForFunction(() => {
      const v = document.querySelector("video");
      return !v.paused && v.currentTime > 5.2;
    });
  }
}
