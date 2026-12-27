import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { requireManifestVersion } from "../extension/scripts/manifest-version.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { distDirName, resolveTargetBrowser } from "./target-browser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const extensionDir = path.join(rootDir, "extension");
const targetBrowser = resolveTargetBrowser();
const distDir = path.join(extensionDir, distDirName(targetBrowser));
const releaseDir = path.join(rootDir, "release");

async function readVersion(file) {
  return JSON.parse(await readFile(file, "utf8")).version;
}

// Check the actual build before removing a previous archive. A direct
// invocation can encounter a dist directory from an earlier release.
const [rootVersion, packageVersion, manifestVersion] = await Promise.all([
  readVersion(path.join(rootDir, "package.json")),
  readVersion(path.join(extensionDir, "package.json")),
  readVersion(path.join(distDir, "manifest.json")),
]);
const version = requireManifestVersion(rootVersion);
if (packageVersion !== version || manifestVersion !== version) {
  throw new Error(
    `Release version mismatch for ${targetBrowser}: workspace=${version}, extension=${packageVersion}, built manifest=${manifestVersion}. Update the workspace version and rebuild before packaging.`,
  );
}

const zipName = `bili-syncplay-extension-v${version}-${targetBrowser}.zip`;
const zipPath = path.join(releaseDir, zipName);
// This copy is an unsigned XPI. Mozilla signing is a separate distribution step.
const xpiPath =
  targetBrowser === "firefox"
    ? path.join(releaseDir, `bili-syncplay-extension-v${version}-firefox.xpi`)
    : null;

await mkdir(releaseDir, { recursive: true });
await rm(zipPath, { force: true });
if (xpiPath) {
  await rm(xpiPath, { force: true });
}

if (process.platform === "win32") {
  await run(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `Compress-Archive -Path '${distDir}\\*' -DestinationPath '${zipPath}' -Force`,
    ],
    rootDir,
  );
} else {
  await run("zip", ["-rq", zipPath, "."], distDir);
}

console.log(`Release package created: ${zipPath}`);

if (xpiPath) {
  await copyFile(zipPath, xpiPath);
  console.log(`Release package created: ${xpiPath}`);
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: "inherit",
      shell: false,
    });

    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`${command} exited with code ${code ?? "unknown"}`));
    });
  });
}
