import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
} from "node:fs/promises";
import { join, relative } from "node:path";
import { buildIsolatedExtension } from "../../../bench/lib/playback-browser.mjs";
import { workspace, type Run } from "./run.js";

export type Target = "chrome" | "firefox";
export type Build = Readonly<{
  dir: string;
  runId: string;
  target: Target;
  sink: string;
  digest: string;
}>;

async function inspect(dir: string, target: Target, sink: string) {
  const manifest = JSON.parse(
    await readFile(join(dir, "manifest.json"), "utf8"),
  );
  const version = JSON.parse(
    await readFile(join(workspace, "package.json"), "utf8"),
  ).version;
  const { service_worker: worker, scripts } = manifest.background;
  const matches =
    target === "chrome"
      ? worker === "background.js" && !scripts
      : !worker && scripts?.length === 1 && scripts[0] === "background.js";
  if (
    !matches ||
    manifest.version !== version ||
    manifest.manifest_version !== 3
  )
    throw Error("Extension target or version mismatch");
  const names = await readdir(dir, { recursive: true, withFileTypes: true });
  const hash = createHash("sha256");
  const paths: string[] = [];
  for (const entry of names) {
    if (entry.isSymbolicLink()) throw Error("Linked extension resource");
    if (entry.isFile()) paths.push(join(entry.parentPath, entry.name));
  }
  const required = [
    "manifest.json",
    "background.js",
    "content.js",
    "page-bridge.js",
    "popup.js",
    "popup.html",
    "popup.css",
    ...Object.values<string>(manifest.icons),
  ];
  for (const file of required)
    if (!paths.includes(join(dir, file)))
      throw Error("Missing extension resource: " + file);
  for (const path of paths.sort()) {
    const data = await readFile(path);
    const name = relative(dir, path);
    if (name === "background.js" && !data.includes(JSON.stringify(sink)))
      throw Error("Incorrect bootstrap destination");
    if (name === "driver.html") throw Error("Unexpected benchmark driver");
    hash.update(JSON.stringify([name, data.length])).update(data);
  }
  return { digest: hash.digest("hex"), paths };
}

export async function buildExtension(
  run: Run,
  target: Target,
  sink: string,
  prepare?: (dir: string) => Promise<() => Promise<void>>,
): Promise<Build> {
  const url = new URL(sink);
  if (
    url.protocol !== "ws:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.href !== sink
  )
    throw Error("Expected local bootstrap address");
  const tmp = await mkdtemp(join(run.runtime, "build-"));
  const stage = await buildIsolatedExtension(tmp, sink, undefined, {
    root: workspace,
    target,
    prepare,
  });
  const { paths, digest } = await inspect(stage, target, sink);
  for (const path of paths) await chmod(path, 0o400);
  const parent = join(run.runtime, "extension");
  await mkdir(parent, { recursive: true });
  const dir = join(parent, target);
  await rename(stage, dir);
  return Object.freeze({ dir, runId: run.id, target, sink, digest });
}

export async function validateBuild(
  run: Run,
  build: Build,
  target: Target,
  sink: string,
) {
  const expected = join(run.runtime, "extension", target);
  if (
    build.runId !== run.id ||
    build.target !== target ||
    build.sink !== sink ||
    build.dir !== expected ||
    (await realpath(expected)) !== expected
  )
    throw Error("Build does not belong to this run");
  if ((await inspect(expected, target, sink)).digest !== build.digest)
    throw Error("Changed extension files");
}
