import { readFile } from "node:fs/promises";
import { command } from "./runtime.mjs";

export async function sampleClip(dir, seconds) {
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
    dir + "/sample.webm",
  ]);
  return readFile(dir + "/sample.webm", "base64");
}
