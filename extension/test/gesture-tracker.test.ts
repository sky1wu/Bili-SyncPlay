import assert from "node:assert/strict";
import test from "node:test";
import {
  isGestureInsidePlayer,
  isRateControlGesture,
  startPlayerPointerTracking,
  startUserGestureTracking,
} from "../src/content/gesture-tracker";

class FakeElement {
  constructor(
    private readonly matchedSelectors: Record<string, boolean> = {},
    readonly isContentEditable = false,
  ) {}
  closest(selector: string): FakeElement | null {
    return this.matchedSelectors[selector] ? this : null;
  }
}

const PLAYER_SELECTOR = ".bpx-player-container, #bilibili-player";
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

function withElementStub(run: () => void): void {
  const originalElement = (globalThis as { Element?: unknown }).Element;
  (globalThis as { Element?: unknown }).Element = FakeElement;
  try {
    run();
  } finally {
    (globalThis as { Element?: unknown }).Element = originalElement;
  }
}

function fakeEvent(
  type: string,
  target: unknown,
  key?: string,
  repeat = false,
): Event {
  return { type, target, key, repeat } as unknown as Event;
}

test("isGestureInsidePlayer recognises pointer gestures inside the player only", () => {
  withElementStub(() => {
    const inPlayer = new FakeElement({ [PLAYER_SELECTOR]: true });
    const blank = new FakeElement({});
    assert.equal(
      isGestureInsidePlayer(fakeEvent("pointerdown", inPlayer)),
      true,
    );
    assert.equal(isGestureInsidePlayer(fakeEvent("click", blank)), false);
  });
});

test("isGestureInsidePlayer rejects gestures on editable fields even inside the player", () => {
  withElementStub(() => {
    const danmakuInput = new FakeElement({
      [PLAYER_SELECTOR]: true,
      [EDITABLE_SELECTOR]: true,
    });
    assert.equal(
      isGestureInsidePlayer(fakeEvent("click", danmakuInput)),
      false,
    );
  });
});

test("isGestureInsidePlayer rejects non-`false` contenteditable variants (e.g. plaintext-only)", () => {
  withElementStub(() => {
    // A rich danmaku/comment box using contenteditable="plaintext-only" matches
    // the broadened `[contenteditable]:not([contenteditable="false"])` selector.
    const plaintextOnlyBox = new FakeElement({
      [PLAYER_SELECTOR]: true,
      [EDITABLE_SELECTOR]: true,
    });
    assert.equal(
      isGestureInsidePlayer(fakeEvent("keydown", plaintextOnlyBox, " ")),
      false,
    );
  });
});

test("isGestureInsidePlayer rejects targets that inherit editability", () => {
  withElementStub(() => {
    // A node nested inside a contenteditable host: no selector match on itself,
    // but `isContentEditable` is true.
    const inheritedEditable = new FakeElement(
      { [PLAYER_SELECTOR]: true },
      true,
    );
    assert.equal(
      isGestureInsidePlayer(fakeEvent("keydown", inheritedEditable, "k")),
      false,
    );
  });
});

test("isGestureInsidePlayer treats only play-toggle keys as in-player intent", () => {
  withElementStub(() => {
    const body = new FakeElement({});
    assert.equal(isGestureInsidePlayer(fakeEvent("keydown", body, " ")), true);
    assert.equal(isGestureInsidePlayer(fakeEvent("keydown", body, "k")), true);
    assert.equal(
      isGestureInsidePlayer(fakeEvent("keydown", body, "Escape")),
      false,
    );
  });
});

test("isGestureInsidePlayer ignores auto-repeat keydowns from a held play key", () => {
  withElementStub(() => {
    const body = new FakeElement({});
    // First discrete press counts; the auto-repeat events while held do not, so a
    // single held press cannot keep refreshing the in-player gesture timestamp.
    assert.equal(
      isGestureInsidePlayer(fakeEvent("keydown", body, " ", false)),
      true,
    );
    assert.equal(
      isGestureInsidePlayer(fakeEvent("keydown", body, " ", true)),
      false,
    );
  });
});

test("isGestureInsidePlayer returns false for a non-element target", () => {
  withElementStub(() => {
    assert.equal(isGestureInsidePlayer(fakeEvent("keydown", null, " ")), false);
  });
});

test("startUserGestureTracking reports whether each gesture was inside the player", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const listeners: Array<{ type: string; handler: (event: Event) => void }> =
    [];
  Object.assign(globalThis, {
    document: {
      addEventListener(type: string, handler: (event: Event) => void) {
        listeners.push({ type, handler });
      },
    },
    window: {
      addEventListener(type: string, handler: (event: Event) => void) {
        listeners.push({ type, handler });
      },
    },
  });
  const reports: boolean[] = [];

  try {
    withElementStub(() => {
      startUserGestureTracking((insidePlayer) => {
        reports.push(insidePlayer);
      });
      const clickHandler = listeners.find(
        (entry) => entry.type === "click",
      )?.handler;
      assert.ok(clickHandler);
      clickHandler?.(
        fakeEvent("click", new FakeElement({ [PLAYER_SELECTOR]: true })),
      );
      clickHandler?.(fakeEvent("click", new FakeElement({})));
      const popstateHandler = listeners.find(
        (entry) => entry.type === "popstate",
      )?.handler;
      popstateHandler?.(fakeEvent("popstate", null));
    });

    // in-player click → true, blank click → false, popstate → false.
    assert.deepEqual(reports, [true, false, false]);
  } finally {
    Object.assign(globalThis, {
      document: originalDocument,
      window: originalWindow,
    });
  }
});

interface RegisteredListener {
  type: string;
  handler: (event: Event) => void;
}

function installEventTargetStubs() {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const documentListeners: RegisteredListener[] = [];
  const windowListeners: RegisteredListener[] = [];

  Object.assign(globalThis, {
    document: {
      addEventListener(type: string, handler: (event: Event) => void) {
        documentListeners.push({ type, handler });
      },
    },
    window: {
      addEventListener(type: string, handler: (event: Event) => void) {
        windowListeners.push({ type, handler });
      },
    },
  });

  return {
    documentListeners,
    windowListeners,
    restore() {
      Object.assign(globalThis, {
        document: originalDocument,
        window: originalWindow,
      });
    },
  };
}

test("player pointer tracking ends on matching release, cancellation, blur or pagehide", (t) => {
  const stubs = installEventTargetStubs();
  t.after(stubs.restore);
  const changes: boolean[] = [];
  startPlayerPointerTracking(
    (press) => changes.push(press !== null),
    () => null,
  );
  withElementStub(() => {
    const slider = new FakeElement({
      [PLAYER_SELECTOR]: true,
      [EDITABLE_SELECTOR]: true,
    });
    const fire = (type: string, pointerId = 1, target = slider) => {
      const handler = stubs.windowListeners.find(
        (listener) => listener.type === type,
      )!.handler;
      handler(
        Object.assign(fakeEvent(type, target), {
          pointerId,
          isTrusted: true,
          isPrimary: true,
          button: 0,
        }),
      );
    };
    fire("pointerdown", 1, new FakeElement());
    fire("pointerup");
    assert.deepEqual(changes, []);
    for (const end of ["pointerup", "pointercancel", "blur", "pagehide"]) {
      fire("pointerdown");
      fire("pointerup", 2);
      assert.equal(changes.at(-1), true);
      fire(end);
      assert.equal(changes.at(-1), false);
    }
  });
});

test("startUserGestureTracking treats browser history popstate as a user gesture", () => {
  const stubs = installEventTargetStubs();
  let gestures = 0;

  try {
    startUserGestureTracking(() => {
      gestures += 1;
    });

    const popstateListener = stubs.windowListeners.find(
      (listener) => listener.type === "popstate",
    );
    assert.ok(
      popstateListener,
      "expected a popstate listener on window for back/forward navigation",
    );

    // popstate is only registered on window, never on document.
    assert.equal(
      stubs.documentListeners.some((listener) => listener.type === "popstate"),
      false,
    );

    popstateListener?.handler(new Event("popstate"));
    assert.equal(gestures, 1);
  } finally {
    stubs.restore();
  }
});

function fakeRateKeyEvent(
  options: {
    key?: string;
    code?: string;
    shiftKey?: boolean;
    repeat?: boolean;
    target?: unknown;
    type?: string;
  } = {},
): Event {
  return {
    type: options.type ?? "keydown",
    target: options.target ?? new FakeElement({}),
    key: options.key,
    code: options.code,
    shiftKey: options.shiftKey ?? false,
    repeat: options.repeat ?? false,
  } as unknown as Event;
}

test("isRateControlGesture matches Bilibili's Shift+1 / Shift+2 speed keys", () => {
  withElementStub(() => {
    // Matched on `code`: with Shift held, `key` is the SHIFTED character ("!"
    // on a US layout), so a `key` comparison would never fire.
    assert.equal(
      isRateControlGesture(
        fakeRateKeyEvent({ code: "Digit1", key: "!", shiftKey: true }),
      ),
      true,
    );
    assert.equal(
      isRateControlGesture(
        fakeRateKeyEvent({ code: "Digit2", key: "@", shiftKey: true }),
      ),
      true,
    );
    // Without Shift the same physical keys do nothing to the rate.
    assert.equal(
      isRateControlGesture(fakeRateKeyEvent({ code: "Digit1", key: "1" })),
      false,
    );
    // Unrelated shifted key.
    assert.equal(
      isRateControlGesture(
        fakeRateKeyEvent({ code: "Digit3", key: "#", shiftKey: true }),
      ),
      false,
    );
  });
});

test("isRateControlGesture excludes ArrowRight entirely, held or not", () => {
  withElementStub(() => {
    // Holding ArrowRight engages 3x, but only while held: on release the player
    // restores the rate it saved when the hold began, which mid-catch-up is our
    // TEMPORARY rate. Treating the hold as a takeover would end the session,
    // drop its restore, and let both the transient 3x and that temporary rate go
    // out tagged `explicit-ratechange` — exactly the pollution #238 is about
    // (its logs show `3`, `3`, `0.9223063476562674`, `0.9223063476562674`).
    assert.equal(
      isRateControlGesture(
        fakeRateKeyEvent({ key: "ArrowRight", repeat: true }),
      ),
      false,
    );
    // A short press is a 5s seek and never touches the rate at all.
    assert.equal(
      isRateControlGesture(
        fakeRateKeyEvent({ key: "ArrowRight", repeat: false }),
      ),
      false,
    );
  });
});

test("isRateControlGesture ignores speed keys typed into an editable target", () => {
  withElementStub(() => {
    assert.equal(
      isRateControlGesture(
        fakeRateKeyEvent({
          code: "Digit2",
          key: "@",
          shiftKey: true,
          target: new FakeElement({ [EDITABLE_SELECTOR]: true }),
        }),
      ),
      false,
    );
    assert.equal(
      isRateControlGesture(
        fakeRateKeyEvent({
          code: "Digit1",
          key: "!",
          shiftKey: true,
          target: new FakeElement({}, true),
        }),
      ),
      false,
    );
  });
});

test("isRateControlGesture ignores non-keydown events", () => {
  withElementStub(() => {
    assert.equal(
      isRateControlGesture(
        fakeRateKeyEvent({ type: "click", code: "Digit2", shiftKey: true }),
      ),
      false,
    );
  });
});

test("startUserGestureTracking reports the rate-control flag separately", () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const listeners: Array<{ type: string; handler: (event: Event) => void }> =
    [];
  Object.assign(globalThis, {
    document: {
      addEventListener(type: string, handler: (event: Event) => void) {
        listeners.push({ type, handler });
      },
    },
    window: {
      addEventListener(type: string, handler: (event: Event) => void) {
        listeners.push({ type, handler });
      },
    },
  });
  const reports: Array<{ insidePlayer: boolean; rateControl: boolean }> = [];

  try {
    withElementStub(() => {
      startUserGestureTracking((insidePlayer, rateControl) => {
        reports.push({ insidePlayer, rateControl });
      });
      const keydownHandler = listeners.find(
        (entry) => entry.type === "keydown",
      )?.handler;
      assert.ok(keydownHandler);

      // A speed key is a rate-control gesture but NOT an in-player play intent:
      // feeding it into that predicate would authorize the page-load autoplay.
      keydownHandler?.(
        fakeRateKeyEvent({ code: "Digit2", key: "@", shiftKey: true }),
      );
      // A play-toggle key is the opposite.
      keydownHandler?.(fakeRateKeyEvent({ key: "k" }));

      assert.deepEqual(reports, [
        { insidePlayer: false, rateControl: true },
        { insidePlayer: true, rateControl: false },
      ]);
    });
  } finally {
    Object.assign(globalThis, {
      document: originalDocument,
      window: originalWindow,
    });
  }
});
