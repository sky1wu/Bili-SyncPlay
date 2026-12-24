import assert from "node:assert/strict";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";

// Called only on the private source copy before esbuild. Never edit the checkout.
export async function legacyClockControl(dir: string) {
  const file = join(dir, "extension/src/background/clock-controller.ts");
  const backup = join(dir, "clock-controller.backup");
  const source = await readFile(file, "utf8");
  const current =
    "return extrapolatePlayingRoomState(state, now - playbackAnchor!.atMs);";
  assert.equal(source.split(current).length, 2, "Clock compensation changed");
  await copyFile(file, backup, constants.COPYFILE_EXCL);
  await writeFile(
    file,
    source.replace(
      current,
      "const estimatedServerNow = Date.now() + (args.clockState.clockOffsetMs ?? 0);\n    return extrapolatePlayingRoomState(state, estimatedServerNow - state.playback.serverTime);",
    ),
    "utf8",
  );
  return async () => {
    await copyFile(backup, file);
    assert.equal(await readFile(file, "utf8"), source);
  };
}
