// A member token survives worker eviction in storage.session. Reserve a range
// there before accepting messages so even an unconfirmed share cannot collide
// with a fresh operation after restart. No storage I/O on the playback path.
const KEY = "bili-syncplay-next-sequence-base";
const RANGE = 2 ** 32;

export function createPlaybackSequence() {
  let seq = 0;
  let end = 0;
  async function reserve(storage: {
    get(key: string): Promise<Record<string, unknown>>;
    set(values: Record<string, number>): Promise<void>;
  }): Promise<void> {
    const stored = (await storage.get(KEY))[KEY] ?? 0;
    if (
      typeof stored !== "number" ||
      !Number.isSafeInteger(stored) ||
      stored < 0 ||
      !Number.isSafeInteger(stored + RANGE)
    ) {
      throw new Error("Invalid playback sequence range");
    }
    await storage.set({ [KEY]: stored + RANGE });
    seq = stored;
    end = stored + RANGE;
  }

  function next() {
    if (seq === end) throw new Error("Playback sequence exhausted");
    return ++seq;
  }
  return { reserve, next };
}
