import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dispose } from "../../../bench/spike/runtime.mjs";

export const workspace = fileURLToPath(new URL("../../../", import.meta.url));
type Disposer = () => void | Promise<void>;
type Root = "runtime" | "artifacts";

async function safeDirectory(path: string, exclusive = false) {
  if (!exclusive) await mkdir(path, { recursive: true, mode: 0o700 });
  else await mkdir(path, { mode: 0o700 });
  if ((await lstat(path)).isSymbolicLink() || (await realpath(path)) !== path)
    throw Error("Unsafe E2E directory");
}

export interface Run {
  readonly id: string;
  readonly runtime: string;
  readonly artifacts: string;
  defer(fn: Disposer): void;
  close(): Promise<void>;
}

export async function createRun(
  base = workspace,
  timeout = 15000,
): Promise<Run> {
  const id = randomUUID();
  const temp = resolve(await realpath(base), ".tmp");
  await safeDirectory(temp);
  async function allocate(kind: Root) {
    const parent = join(temp, "e2e-" + kind);
    await safeDirectory(parent);
    const path = join(parent, id);
    await safeDirectory(path, true);
    return path;
  }
  const runtime = await allocate("runtime");
  const stack: Disposer[] = [];
  let closing: Promise<void> | undefined;
  const remove = async () => {
    if (
      dirname(runtime) !== join(temp, "e2e-runtime") ||
      (await realpath(runtime)) !== runtime ||
      (await lstat(runtime)).isSymbolicLink()
    )
      throw Error("Refusing unsafe runtime cleanup");
    await rm(runtime, { recursive: true });
  };
  try {
    const artifacts = await allocate("artifacts");
    return Object.freeze({
      id,
      runtime,
      artifacts,
      defer(fn: Disposer) {
        if (closing) throw Error("Run already closing");
        stack.push(fn);
      },
      close() {
        closing ??= Promise.resolve().then(() =>
          dispose([remove, ...stack], timeout),
        );
        return closing;
      },
    });
  } catch (error) {
    await remove();
    throw error;
  }
}

export async function withRun<T>(run: Run, work: () => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    try {
      await run.close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Execution and cleanup failed",
        { cause: cleanup },
      );
    }
    throw error;
  }
  await run.close();
  return result;
}
