import { readFile } from "node:fs/promises";
import { command } from "./runtime.mjs";

export async function sampleClip(dir, seconds, split = false) {
  const encode = (name, extra) =>
    command("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=160x90:rate=8",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440",
      "-t",
      String(seconds),
      "-c:v",
      "libvpx",
      "-g",
      "8",
      "-c:a",
      "libopus",
      "-b:a",
      "12k",
      ...extra,
      dir + "/" + name + ".webm",
    ]);
  if (split) {
    encode("video", ["-an"]);
    encode("audio", ["-vn"]);
    return Promise.all(
      ["video", "audio"].map((name) =>
        readFile(dir + "/" + name + ".webm", "base64"),
      ),
    );
  }
  encode("sample", []);
  return readFile(dir + "/sample.webm", "base64");
}
