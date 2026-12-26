// Selectors for the Bilibili video player container across page types (normal
// video, bangumi, festival). A pointer gesture is treated as a play intent only
// when it lands inside one of these.
const PLAYER_CONTAINER_SELECTOR = ".bpx-player-container, #bilibili-player";

// Editable targets (the danmaku / comment input) are never a play intent, even
// when nested inside the player container. The `[contenteditable]` clause
// excludes only the explicit `false` value so every truly editable variant
// (empty string, `true`, `plaintext-only`, …) is covered; `isContentEditable`
// below additionally catches targets that inherit editability from an ancestor.
const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

// Keys that toggle playback on Bilibili. A keydown only counts as an in-player
// play intent for these (so Esc/Tab/typing do not authorize playback).
const PLAY_TOGGLE_KEYS = new Set([" ", "Spacebar", "k", "K"]);

// Physical keys that set a playback SPEED on Bilibili when combined with Shift
// (Shift+1 → 1x, Shift+2 → 2x). Matched on `code` rather than `key` because
// `key` carries the SHIFTED character — Shift+1 reports "!" on a US layout — so
// a `key` comparison would silently never match. `code` is the physical key and
// is layout-independent.
const RATE_CONTROL_SHIFT_CODES = new Set(["Digit1", "Digit2"]);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return (
    target.closest(EDITABLE_SELECTOR) !== null ||
    (target as HTMLElement).isContentEditable
  );
}

/**
 * Whether a gesture is the user operating the player's playback-SPEED control.
 *
 * Deliberately separate from {@link isGestureInsidePlayer}: that predicate
 * authorizes PLAYBACK on "load paused" pages, so widening it with speed keys
 * would wave the page-load autoplay through. This one only ever ends a rate
 * catch-up session, so the two must not share a key set.
 *
 * Its whole purpose is to be POSITIVE evidence that something other than our own
 * catch-up moved the rate. Inferring that from "the element's rate is not the one
 * we wrote" does not work — the player resets the live rate by itself while
 * recovering from a stall — so the signal has to come from the input itself.
 *
 * Only PERSISTENT rate selections count. Bilibili's hold-ArrowRight 3x is
 * deliberately excluded even though it is a speed gesture: it lasts only while
 * the key is held, and on release the player restores the rate it saved when the
 * hold began — which, mid-catch-up, is our temporary rate. Ending the session for
 * it would drop the restore, leave `getActiveCorrectionBaseRate` empty, and let
 * both the transient 3x and that restored temporary rate go out tagged
 * `explicit-ratechange` (which the server's timeline check does not reject),
 * re-creating the very rate pollution #238 is about. That exact sequence is in
 * the #238 logs: `3` twice, then `0.9223063476562674` twice, all explicit.
 *
 * What this buys is confined to the RATE: the session survives, so broadcasts
 * keep reporting the room's base rate instead of 3x or the value restored on
 * release. It is NOT a local-only skim. Each keydown still refreshes
 * `lastUserGestureAt`, so the ratechange entering/leaving 3x is recorded as an
 * explicit action, `shouldSuppressActiveSoftApplyBroadcast` lets the broadcast
 * through, and its `currentTime` is the local playhead — by then seconds ahead.
 * Peers follow that jump. They do so for any forward jump, with or without the
 * `explicit-ratechange` tag: `playback-authority`'s timeline check only rejects
 * updates that drift BACK behind the room (`driftsBackBehindCurrent`). Whether a
 * fast-forward should move the room is a product question this fix does not
 * touch — it behaves identically when no catch-up is running.
 */
export function isRateControlGesture(event: Event): boolean {
  if (event.type !== "keydown" || isEditableTarget(event.target)) {
    return false;
  }
  const keyboardEvent = event as KeyboardEvent;
  return (
    keyboardEvent.shiftKey && RATE_CONTROL_SHIFT_CODES.has(keyboardEvent.code)
  );
}

/**
 * Whether a user gesture event represents an intent to control the player
 * itself — a pointer/touch gesture inside the player container, or a play-toggle
 * key. Used to authorize manual playback of a non-shared video on a "load
 * paused" page WITHOUT letting a stray click on blank space / a popup (the
 * gesture tracker is document/window level) wave through the page-load autoplay.
 */
export function isGestureInsidePlayer(event: Event): boolean {
  const target = event.target;
  if (!(target instanceof Element)) {
    return false;
  }
  if (
    target.closest(EDITABLE_SELECTOR) ||
    (target as HTMLElement).isContentEditable
  ) {
    return false;
  }
  if (event.type === "keydown") {
    const keyboardEvent = event as KeyboardEvent;
    // Auto-repeat keydowns from holding the key are not discrete play intents.
    // Counting them would keep refreshing `lastUserGestureInPlayerAt` past a
    // forced pause, letting a single held press masquerade as a NEW post-pause
    // gesture and wrongly release the load hold without the user pressing again.
    if (keyboardEvent.repeat) {
      return false;
    }
    return PLAY_TOGGLE_KEYS.has(keyboardEvent.key);
  }
  return target.closest(PLAYER_CONTAINER_SELECTOR) !== null;
}

export interface PlayerPointer {
  readonly video: HTMLVideoElement | null;
  moved: boolean;
  seek: { at: number; position: number } | null;
}

// Track the lifetime of a press independently of play authorization. A native
// range is an input, so it deliberately fails isGestureInsidePlayer. Neither
// holding nor releasing a pointer should refresh the general gesture clock.
export function startPlayerPointerTracking(
  onChange: (press: PlayerPointer | null) => void,
  getVideo: () => HTMLVideoElement | null,
) {
  let pointer: { id: number; target: Element; press: PlayerPointer } | null =
    null;
  const release = () => {
    if (pointer === null) return;
    pointer = null;
    onChange(null);
  };
  const end = (event: PointerEvent) => {
    if (event.pointerId === pointer?.id) release();
  };
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (!event.isTrusted || !event.isPrimary || event.button !== 0) return;
      release();
      if (
        event.target instanceof Element &&
        event.target.closest(PLAYER_CONTAINER_SELECTOR)
      ) {
        pointer = {
          id: event.pointerId,
          target: event.target,
          press: { video: getVideo(), moved: false, seek: null },
        };
        onChange(pointer.press);
      }
    },
    true,
  );
  // Only a trusted interaction that actually moved this player can start a
  // seek after gesture grace. Compare capture and bubble on the same event:
  // a range can use arbitrary units and a custom progress bar has no value.
  const before = new WeakMap<
    Event,
    { press: PlayerPointer; position: number }
  >();
  const capture = (event: Event) => {
    if (!pointer || !event.isTrusted) return;
    if (event.type === "input" && event.target !== pointer.target) return;
    if (
      event.type === "pointermove" &&
      (event as PointerEvent).pointerId !== pointer.id
    )
      return;
    const { press } = pointer;
    press.moved = true;
    if (press.video)
      before.set(event, { press, position: press.video.currentTime });
  };
  const confirm = (event: Event) => {
    if (!pointer) return;
    const start = before.get(event);
    if (!start || start.press !== pointer.press) return;
    const { video } = start.press;
    if (video?.seeking && video.currentTime !== start.position) {
      start.press.seek = { at: performance.now(), position: video.currentTime };
    }
  };
  for (const type of [
    "input",
    "pointermove",
    "mousemove",
    "touchmove",
  ] as const) {
    window.addEventListener(type, capture, true);
    window.addEventListener(type, confirm);
  }
  window.addEventListener("pointerup", end, true);
  window.addEventListener("pointercancel", end, true);
  window.addEventListener("blur", release);
  window.addEventListener("pagehide", release);
}

export function startUserGestureTracking(
  onGesture: (insidePlayer: boolean, rateControl: boolean) => void,
): void {
  const gestureEvents: Array<keyof DocumentEventMap> = [
    "pointerdown",
    "mousedown",
    "click",
    "touchstart",
    "keydown",
  ];

  const handleGesture = (event: Event) => {
    onGesture(isGestureInsidePlayer(event), isRateControlGesture(event));
  };

  for (const eventName of gestureEvents) {
    document.addEventListener(eventName, handleGesture, true);
    window.addEventListener(eventName, handleGesture, true);
  }

  // Browser-level history navigation (back/forward, or a bookmarked entry
  // resolved within the SPA) fires `popstate` rather than any of the pointer /
  // key events above. Treat it as a user gesture so it is not mistaken for
  // player-driven autoplay continuation (which uses `pushState` and never
  // emits `popstate`); otherwise a sharer using the browser back/forward
  // controls would auto-share the destination without the manual share step.
  // It is never an in-player play intent.
  window.addEventListener("popstate", () => onGesture(false, false), true);
}
