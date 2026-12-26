import {
  hasGestureBeenRecorded,
  resetUserGestureState,
  type ContentRuntimeState,
} from "./runtime-state";
import {
  isAddressBarOpaqueVideoUrl,
  isUnstableSharedVideoUrl,
  normalizePageVisitUrl,
} from "./video-identity";
import { forcePauseVideo } from "./player-binding";

export interface NavigationController {
  start(): void;
  /**
   * Runs the navigation check immediately, outside the poll cadence. Wired to the
   * page-world SPA navigation signal so a non-shared page's load autoplay is
   * suppressed the instant the URL changes instead of up to one poll interval
   * later. Idempotent — a redundant call on an unchanged URL is a no-op.
   */
  notifyNavigation(): void;
  destroy(): void;
}

export function createNavigationController(args: {
  runtimeState: ContentRuntimeState;
  intervalMs: number;
  userGestureGraceMs: number;
  initialRoomStatePauseHoldMs: number;
  /**
   * How long a recorded shared-video natural end stays usable as evidence that
   * the navigation which follows is that video's autoplay-next. Deliberately
   * independent of {@link initialRoomStatePauseHoldMs}: that one bounds how long
   * a page-load autoplay is suppressed, this one has to outlast Bilibili's
   * next-video countdown (~5s between `ended` and the SPA navigation). Sharing
   * the pause hold's 3s made the marker expire before every countdown-driven
   * autoplay, which silently disabled the season-page branch it exists for.
   */
  sharedVideoNaturalEndWindowMs: number;
  getCurrentPageUrl: () => string;
  normalizeVideoPageUrl: (url: string) => string | null;
  /**
   * An immutable natural-end identity currently being confirmed. The SPA
   * navigation it caused must join this before resetting playback generations;
   * otherwise the reset invalidates the evidence needed to classify itself.
   */
  getPendingNaturalEndResolution?: () => Promise<unknown> | null;
  /**
   * Resolves the in-player video URL for pages whose address bar does not reflect
   * the currently playing video. Festival pages keep a fixed `/festival/<id>`
   * route in the address bar while the player swaps videos, so `getCurrentPageUrl`
   * never changes across an autoplay-next and the navigation watcher would never
   * observe it. This returns the page-bridge snapshot's resolved share URL (with
   * `bvid`/`cid`) when available, or `null` to fall back to
   * {@link getCurrentPageUrl} (e.g. before the snapshot resolves, or on pages
   * whose address bar already reflects the video such as `/video/` and bangumi
   * episode pages).
   */
  getResolvedVideoUrl?: () => string | null;
  isSupportedVideoPage: (url: string) => boolean;
  clearFestivalSnapshot: () => void;
  attachPlaybackListeners: () => void;
  getVideoElement: () => HTMLVideoElement | null;
  pauseVideo: (video: HTMLVideoElement) => void;
  /** Resumes a video this controller's own arrival hold paused. */
  playVideo: (video: HTMLVideoElement) => Promise<void>;
  hydrateRoomState: () => Promise<void>;
  activatePauseHold: (durationMs?: number) => void;
  scheduleAutoShareNextVideo?: (input: {
    previousSharedUrl: string;
    nextNormalizedPageUrl: string;
    /**
     * The sharer's own in-flight auto-share target this navigation advanced FROM
     * (the previous chain step), or `null` when this is not a chained step (it
     * came straight from the room's confirmed shared video). A `null` value marks
     * a fresh chain so the auto-share controller resets its sent-target lineage;
     * a non-null value continues the current chain.
     */
    previousAutoShareTargetUrl: string | null;
  }) => void;
  cancelAutoShareNextVideo?: () => void;
  debugLog: (message: string) => void;
  /**
   * Monotonic time source. Every timestamp this controller stores and every
   * window it compares is an interval measured on this machine, so none of them
   * may move when the wall clock is stepped. The wall clock is only correct for
   * the wire field `PlaybackState.updatedAt`, which is produced elsewhere.
   */
  getMonotonicNow?: () => number;
}): NavigationController {
  const monotonicNow = () => args.getMonotonicNow?.() ?? performance.now();
  // Compares the path portion of two page URLs (ignoring query/hash), used to
  // tell a same-page festival autoplay from a navigation to a different page.
  const samePathname = (a: string, b: string): boolean => {
    try {
      return (
        new URL(a).pathname.replace(/\/+$/, "") ===
        new URL(b).pathname.replace(/\/+$/, "")
      );
    } catch {
      return a === b;
    }
  };
  // A festival entry with just a bvid normalizes to a stable-looking
  // /video/BV... even though the bridge has yet to identify the part.
  // Only fill in a missing cid on the same visit. An existing part, another
  // bvid, or a new share link still goes through navigation handling.
  function completesFestivalEntry(raw: string, resolved: string): boolean {
    if (
      !isAddressBarOpaqueVideoUrl(raw) ||
      !samePathname(raw, resolved) ||
      normalizePageVisitUrl(raw) !== normalizePageVisitUrl(lastObservedPageUrl)
    )
      return false;
    const entry = new URL(raw).searchParams;
    const snapshot = new URL(resolved).searchParams;
    const bvid = entry.get("bvid");
    return Boolean(
      bvid &&
      !entry.get("cid") &&
      !entry.get("p") &&
      snapshot.get("bvid") === bvid &&
      snapshot.get("cid"),
    );
  }

  // The observed page identity: the resolved in-player video URL when available
  // (festival pages), otherwise the address bar. Used to seed the initial
  // baseline so a later resolution is recognised as a change.
  const readObservedPageUrl = (): string =>
    args.getResolvedVideoUrl?.() ?? args.getCurrentPageUrl();
  let navigationWatchTimer: number | null = null;
  let pendingNaturalEndNavigationWait: Promise<unknown> | null = null;
  let destroyed = false;
  let lastObservedPageUrl = readObservedPageUrl();
  let lastObservedNormalizedPageUrl =
    args.normalizeVideoPageUrl(lastObservedPageUrl);

  function handlePotentialNavigation(): void {
    const rawPageUrl = args.getCurrentPageUrl();
    const resolvedVideoUrl = args.getResolvedVideoUrl?.() ?? null;
    // On an address-bar-opaque page (festival) the URL never reflects the
    // in-player video, so the page-bridge snapshot is the only reliable identity.
    // While it has not resolved yet — including the brief window right after a
    // same-page autoplay clears it — defer instead of falling back to the address
    // bar: that URL would masquerade as a navigation away from the resolved video
    // and spuriously cancel the just-scheduled auto-share / pause it. Detect the
    // page by its `/festival/` pathname, NOT by whether the normalized URL is
    // unstable: a festival page opened from a share link keeps a frozen
    // `?bvid=A&cid=...` that normalizes to a *stable* old `/video/...`, which the
    // unstable check would miss. A real navigation to a different path is still
    // handled immediately so autoplay there stays suppressed until room state.
    if (
      resolvedVideoUrl === null &&
      args.getResolvedVideoUrl !== undefined &&
      isAddressBarOpaqueVideoUrl(rawPageUrl) &&
      samePathname(rawPageUrl, lastObservedPageUrl)
    ) {
      return;
    }
    const nextPageUrl = resolvedVideoUrl ?? rawPageUrl;
    const nextNormalizedPageUrl = args.normalizeVideoPageUrl(nextPageUrl);

    // The room shares THIS page by its bare (unstable) festival route — the page
    // bridge could not resolve a `bvid`/`cid` when it was shared. Resolving it now
    // is discovery of that share's concrete video.
    const sharedUrlForDiscovery = args.runtimeState.activeSharedUrl;
    const sharedIsUnstableSamePageRoute =
      isUnstableSharedVideoUrl(sharedUrlForDiscovery) &&
      samePathname(sharedUrlForDiscovery, nextPageUrl);
    // The first snapshot resolution of a bare-route festival share to its concrete
    // stable `/video/...`. Record it as the stable "from" anchor for the next
    // same-page autoplay (`activeSharedUrl` itself stays the unstable route until
    // the room confirms a concrete video). Computed before the no-op short-circuits
    // below and recorded inside *each* of them — but never on the fall-through
    // navigation path, where overwriting the anchor with the *new* video would
    // defeat the `effectiveSharedUrl` classification of the very autoplay it is
    // meant to enable. A festival page opened from a share link keeps a frozen
    // `?bvid=A&cid=...`; depending on whether the resolved URL's query order
    // matches the address bar, this discovery hits either the exact-URL no-op or
    // the normalized no-op, so both must anchor it (otherwise the later A→B
    // autoplay cannot be classified as the room share's autoplay and falls into
    // hydration/pause instead of scheduling the auto-share).
    const isBareRouteShareResolution =
      resolvedVideoUrl !== null &&
      nextNormalizedPageUrl !== null &&
      !isUnstableSharedVideoUrl(nextNormalizedPageUrl) &&
      sharedIsUnstableSamePageRoute;

    if (nextPageUrl === lastObservedPageUrl) {
      if (isBareRouteShareResolution) {
        args.runtimeState.resolvedSharedVideoUrl = nextNormalizedPageUrl;
      }
      return;
    }

    if (
      nextNormalizedPageUrl !== null &&
      nextNormalizedPageUrl === lastObservedNormalizedPageUrl
    ) {
      if (isBareRouteShareResolution) {
        args.runtimeState.resolvedSharedVideoUrl = nextNormalizedPageUrl;
      }
      lastObservedPageUrl = nextPageUrl;
      return;
    }

    const pendingNaturalEndResolution =
      args.getPendingNaturalEndResolution?.() ?? null;
    if (pendingNaturalEndResolution) {
      if (pendingNaturalEndNavigationWait !== pendingNaturalEndResolution) {
        pendingNaturalEndNavigationWait = pendingNaturalEndResolution;
        const retryAfterNaturalEnd = () => {
          if (
            destroyed ||
            pendingNaturalEndNavigationWait !== pendingNaturalEndResolution
          ) {
            return;
          }
          pendingNaturalEndNavigationWait = null;
          handlePotentialNavigation();
        };
        void pendingNaturalEndResolution.then(
          retryAfterNaturalEnd,
          retryAfterNaturalEnd,
        );
      }
      return;
    }

    // The normalized video page the tab was showing *before* this navigation.
    // Used to confirm an autoplay actually started from the room's shared video
    // rather than from a local detour the user manually navigated to.
    const previousNormalizedPageUrl = lastObservedNormalizedPageUrl;

    // First concrete resolution of an incomplete festival entry: the page-bridge
    // snapshot just resolved the in-player video to a stable `/video/...` URL.
    // This is the *discovery* of the already-playing video, not an autoplay
    // navigation, so adopt the resolved identity silently instead of running the
    // suppress/pause/auto-share path below — otherwise the sharer's own
    // just-resolved video would be needlessly paused on load. Genuine festival
    // autoplay-next transitions are stable→stable (a resolved video to another
    // resolved video) and skip this guard, so they still schedule the auto-share.
    // Gated on the identity coming from the snapshot (`resolvedVideoUrl`) so a
    // bangumi season→episode navigation, whose address bar genuinely changes, is
    // never silently swallowed here.
    //
    // Restricted to the discovery of a video we cannot confirm as *different* from
    // the room's share. We can confirm "different" only against a stable, known,
    // different shared url; treat as discovery when:
    //   - we are not in a room (no room state governs playback), or
    //   - the resolved video equals `activeSharedUrl`, or
    //   - `activeSharedUrl` is itself an unstable route on this same page (e.g. a
    //     manual share whose page bridge failed fell back to the bare
    //     `/festival/<id>` url) — the route may well resolve to this very video,
    //     so resolving it is discovery, not a switch.
    // Deliberately NOT a discovery when we are in a room but `activeSharedUrl` is
    // still null (joined but the initial `room:state` has not arrived): fall
    // through to the in-room hydration/pause path so a festival video already
    // playing is suppressed until the room's actual shared video is known. If the
    // first resolution is already a confirmably different video — the shared video
    // ended and the player auto-advanced before the snapshot resolved — likewise
    // fall through so the sharer still schedules the auto-share and a non-sharer
    // is still paused.
    if (
      resolvedVideoUrl !== null &&
      (isUnstableSharedVideoUrl(previousNormalizedPageUrl) ||
        completesFestivalEntry(rawPageUrl, resolvedVideoUrl)) &&
      nextNormalizedPageUrl !== null &&
      !isUnstableSharedVideoUrl(nextNormalizedPageUrl) &&
      (!args.runtimeState.activeRoomCode ||
        nextNormalizedPageUrl === sharedUrlForDiscovery ||
        sharedIsUnstableSamePageRoute)
    ) {
      // Record the resolved identity of a bare-route festival share so the next
      // same-page autoplay can use it as a stable "from" anchor (`activeSharedUrl`
      // itself stays the unstable route until the room confirms a concrete video).
      if (sharedIsUnstableSamePageRoute) {
        args.runtimeState.resolvedSharedVideoUrl = nextNormalizedPageUrl;
      }
      lastObservedPageUrl = nextPageUrl;
      lastObservedNormalizedPageUrl = nextNormalizedPageUrl;
      args.debugLog(
        `Adopted resolved video identity ${nextNormalizedPageUrl} from ${previousNormalizedPageUrl} without treating snapshot resolution as a navigation`,
      );
      return;
    }
    // The local video the user was explicitly watching before this navigation
    // (if any). Captured before the reset below so an explicit local-playback
    // intent can be transferred across a detour that auto-advances.
    const previousExplicitNonSharedPlaybackUrl =
      args.runtimeState.explicitNonSharedPlaybackUrl;
    // The next video the local sharer auto-shared but the room has not yet
    // confirmed (`activeSharedUrl` still lags it). Captured before the reset so a
    // chained autoplay whose previous page is this in-flight target is still
    // recognised as a sharer autoplay below. Re-armed only when this navigation
    // is itself a sharer autoplay-next.
    const previousPendingAutoShareTargetUrl =
      args.runtimeState.pendingAutoShareTargetUrl;
    // The resolved identity of a bare-route festival share, captured before the
    // reset below clears it. Used as the stable "from" anchor for a same-page
    // autoplay off a share whose `activeSharedUrl` is still the unstable route.
    const previousResolvedSharedVideoUrl =
      args.runtimeState.resolvedSharedVideoUrl;
    // The page the playback binding force-paused as a "load paused" arrival,
    // captured before `resetUserGestureState` below clears it. The binding acts on
    // the `play` event, which fires the instant the player swaps videos — long
    // before this watcher (a 400ms poll, and on a festival page it cannot even
    // look at the address bar) gets to classify the navigation. So by the time the
    // sharer branch below decides "this is the room's own autoplay-next", the
    // video it is about to auto-share has ALREADY been paused. Remembering which
    // URL that hold was armed for is what lets the branch undo it, and only it:
    // any other pause (the user's own, a buffer stall) leaves this pointing
    // elsewhere or null.
    const previousAutoplayHoldUrl = args.runtimeState.nonSharerAutoplayHoldUrl;
    lastObservedPageUrl = nextPageUrl;
    lastObservedNormalizedPageUrl = nextNormalizedPageUrl;
    args.clearFestivalSnapshot();
    args.runtimeState.pendingPlaybackApplication = null;
    args.runtimeState.explicitNonSharedPlaybackUrl = null;
    args.runtimeState.pendingAutoShareTargetUrl = null;
    args.runtimeState.resolvedSharedVideoUrl = null;
    // Any genuine navigation invalidates an auto-share scheduled by an earlier
    // autoplay. A manual detour — even one that returns to the same target — must
    // not let a stale settle timer fire and auto-share without the manual
    // confirmation. The local-sharer autoplay branch below re-schedules when this
    // navigation is itself a sharer autoplay-next.
    args.cancelAutoShareNextVideo?.();

    if (
      !args.runtimeState.activeRoomCode ||
      !args.isSupportedVideoPage(nextPageUrl)
    ) {
      // DIAGNOSTIC: this early bail runs *after* cancelAutoShareNextVideo above,
      // so a transient non-video URL (e.g. a mid-SPA redirect during bangumi
      // autoplay) silently cancels a still-pending auto-share without logging.
      // Surface it so we can confirm whether it is what drops the auto-share.
      args.debugLog(
        `Navigation to ${nextPageUrl} bailed early (activeRoom=${Boolean(
          args.runtimeState.activeRoomCode,
        )} supportedVideoPage=${args.isSupportedVideoPage(
          nextPageUrl,
        )}); any pending auto-share was cancelled`,
      );
      return;
    }

    // The natural-end marker explains exactly ONE navigation — this one — so it
    // is consumed here, before anything can classify a second. Keeping it alive
    // is not symmetric with the veto that guards it: `resetUserGestureState`
    // below zeroes `lastUserGestureAt`, so by the next navigation the evidence
    // that refuted this one is gone and a manual destination's own follow-up SPA
    // change (a redirect, or a second identity resolution) would sail through as
    // the room's autoplay. Read into locals first; every use below is of these,
    // never of the runtime state.
    const naturalEndUrl = args.runtimeState.sharedVideoNaturalEndUrl;
    const naturalEndAt = args.runtimeState.sharedVideoNaturalEndAt;
    args.runtimeState.sharedVideoNaturalEndUrl = null;
    args.runtimeState.sharedVideoNaturalEndAt = 0;

    const activeSharedUrl = args.runtimeState.activeSharedUrl;
    // The stable anchor for the room's share. Normally `activeSharedUrl`, but when
    // the room shares an address-bar-opaque *route* (a bare-route festival share),
    // `activeSharedUrl` is unstable; fall back to the resolved identity captured
    // for it so a same-page autoplay off that share can still be classified. The
    // background still receives the bare `activeSharedUrl` as `previousSharedUrl`
    // (it must match the room's stored share), so this only affects classification.
    const effectiveSharedUrl =
      activeSharedUrl !== null && isUnstableSharedVideoUrl(activeSharedUrl)
        ? (previousResolvedSharedVideoUrl ?? activeSharedUrl)
        : activeSharedUrl;
    const now = monotonicNow();
    // Captured before `resetUserGestureState` below clears it, so the
    // natural-end check can tell whether a gesture postdates the natural end.
    const lastUserGestureAt = args.runtimeState.lastUserGestureAt;
    const hadRecentUserGesture =
      hasGestureBeenRecorded(lastUserGestureAt) &&
      now - lastUserGestureAt <= args.userGestureGraceMs;
    // We can only positively confirm the navigated page is a *different*
    // (non-shared) video when the room's shared URL and the navigated page URL
    // are both present, stable (not a festival / bangumi-season identity), and
    // different. In every other case the page may still be the shared video:
    //   - page URL equals the shared URL — it is the shared video;
    //   - either URL is still an unstable identity (e.g. a paused shared season
    //     `.../play/ss73077` whose page resolved to `.../play/ep...`, or a
    //     festival route) — we cannot tell whether it is the shared video;
    //   - the shared URL is not yet known (just joined/switched room before the
    //     initial room state arrives) — the page may well be the shared video.
    const canConfirmDifferentVideo =
      effectiveSharedUrl !== null &&
      !isUnstableSharedVideoUrl(effectiveSharedUrl) &&
      nextNormalizedPageUrl !== null &&
      !isUnstableSharedVideoUrl(nextNormalizedPageUrl) &&
      nextNormalizedPageUrl !== effectiveSharedUrl;

    // Anchor the previous shared URL so that broadcasts stay suppressed until
    // the page bridge resolves the new page to a different normalized URL or
    // a fresh shared-video room state arrives. This prevents stale
    // `__INITIAL_STATE__` data captured mid-SPA from being broadcast as
    // updates to the still-shared previous video.
    //
    // Skip the anchor when the user is navigating directly to the shared
    // video URL itself (e.g. coming back to the original episode after a
    // detour) — in that case the page-bridge will correctly resolve to that
    // URL and broadcasts are not at risk of leaking stale data.
    if (activeSharedUrl && nextNormalizedPageUrl !== activeSharedUrl) {
      args.runtimeState.postNavigationAnchorSharedUrl = activeSharedUrl;
      args.runtimeState.postNavigationAnchorSetAt = now;
    } else {
      args.runtimeState.postNavigationAnchorSharedUrl = null;
      args.runtimeState.postNavigationAnchorSetAt = 0;
    }
    resetUserGestureState(args.runtimeState);
    args.attachPlaybackListeners();

    if (canConfirmDifferentVideo) {
      const isLocalSharedSource =
        args.runtimeState.localMemberId !== null &&
        args.runtimeState.activeSharedByMemberId ===
          args.runtimeState.localMemberId;
      // Only treat this as a room-video autoplay when the tab actually
      // autoplayed *from* the shared video. If the page before this navigation
      // was a local detour (e.g. the sharer manually opened video X off the
      // shared A, then X auto-advanced to Y), this is not the room advancing:
      // auto-sharing Y with `previousSharedUrl=A` or pausing a non-sharer's own
      // detour would both be wrong.
      //
      // Also accept the previous page being the sharer's own in-flight auto-share
      // target: during chained autoplay (A→B→C) the player can advance B→C before
      // B's `room:state` returns, so `activeSharedUrl` is still A while the page
      // came from B. Without this the B→C step would look like a local detour and
      // C would never be shared, stranding the room behind the sharer. (The
      // background still defers/skips if the room is not actually behind our
      // share, so a stale target cannot force an out-of-turn share.)
      // A URL-form-independent signal that the shared video just naturally ended
      // on this page, so this navigation is its autoplay-next. It covers two
      // cases the page-URL comparison misses:
      //   - bangumi season pages keep the season URL (`/bangumi/play/ss<id>`) in
      //     the address bar while playing the resolved episode the room shares
      //     (`/bangumi/play/ep<id>`), so the previous page URL never equals
      //     `activeSharedUrl`;
      //   - a seek to the last seconds leaves the gesture window warm at the
      //     autoplay, which would otherwise look like a manual switch.
      // The durable `sharedVideoNaturalEnd*` timestamp is used (not the
      // broadcast-suppression markers) because the gate clears those eagerly —
      // often before this watcher runs — whereas this one survives until the
      // shared URL changes. Bounded by `sharedVideoNaturalEndWindowMs` — which
      // must outlast Bilibili's next-video countdown, NOT the pause hold: the two
      // answer different questions, and equating them expired the marker before
      // every countdown-driven autoplay.
      //
      // Whether a user gesture refutes "the player advanced on its own". The span
      // to ask that over is the natural-end window, NOT `userGestureGraceMs`
      // (~1.2s): the question is "could this gesture be what caused the navigation
      // we are seeing now?", and once the marker is willing to wait 10s for a
      // countdown it must extend the same patience to a slow-resolving SPA click.
      // With only the 1.2s grace, a manual episode click whose navigation resolved
      // more slowly landed inside the window with the gesture already forgotten,
      // and the sharer auto-shared the user's own detour to the whole room (a
      // non-sharer got force-paused).
      //
      // Both spans are anchored to `sharedVideoNaturalEndAt`, NOT to `now`. Ageing
      // the gesture from `now` while the marker ages from the end leaves a sliver
      // where the marker is still valid and the gesture has just aged out (click at
      // 1s, `ended` at 2s, navigation at 11.5s: marker 9.5s old and live, gesture
      // 10.5s old and forgotten) — the same manual click walks through again. The
      // marker is valid for navigations in `[end, end + window]`, and a gesture
      // that could have caused any of those lies in `[end - window, now]`, so that
      // is the span to veto over. It subsumes "recent with respect to now" and
      // removes `now` from this test entirely.
      //
      // Within that span EVERY gesture refutes it. There is deliberately no
      // exception for the seek that produced the end, even though such a seek is
      // genuinely compatible with an autoplay: telling that seek apart from a
      // manual episode click is not something the available signals can do.
      // Both are discrete input, and the timestamps interleave either way — a
      // click can land between `seeking` and `seeked`, and a drag's own release
      // `click` postdates the `pointerdown` that started it. Five review rounds
      // of #236 went into an exception that kept alternating between admitting a
      // manual click (the sharer pushes their private choice to the whole room)
      // and rejecting a real seek-to-end (the room silently stops advancing);
      // each fix for one direction opened the other.
      //
      // So the rule is the simple one, and the cost is stated rather than
      // engineered around: a sharer who drags to the last seconds must share the
      // next episode manually, once. #236's actual case is untouched — passive
      // viewing produces no gesture at all, since only discrete input
      // (pointer/touch/keydown/popstate) refreshes `lastUserGestureAt`, never
      // pointer movement or scrolling. Erring toward not hijacking the room is
      // this file's established trade (see `navigatedFromSharedVideo` below).
      const gestureRefutesNaturalEnd =
        hasGestureBeenRecorded(lastUserGestureAt) &&
        lastUserGestureAt >= naturalEndAt - args.sharedVideoNaturalEndWindowMs;
      // Four things bound the marker, and the last two are what make the wide
      // window safe:
      //   - the marker must still name the current `activeSharedUrl` (any
      //     shared-url change or room teardown clears it outright);
      //   - the window bounds a same-URL replay;
      //   - no user gesture may be a plausible cause of THIS navigation
      //     (`gestureRefutesNaturalEnd`);
      //   - it is consumed above, so it can only ever explain this one navigation.
      const navigatedFromSharedVideoEnd =
        activeSharedUrl !== null &&
        naturalEndUrl === activeSharedUrl &&
        now - naturalEndAt < args.sharedVideoNaturalEndWindowMs &&
        !gestureRefutesNaturalEnd;
      // Classify as the shared video's autoplay only on *provable* evidence that
      // the advance came from the room's shared video:
      //   - a durable natural-end marker for it (`navigatedFromSharedVideoEnd`), or
      //   - the previous page equals the shared anchor — either `activeSharedUrl`
      //     directly, the resolved identity of a bare-route festival share
      //     (`effectiveSharedUrl`), or our own in-flight chained target.
      // We deliberately do NOT infer it from "the first resolution of this festival
      // page landed on some different video": when the page bridge resolves a
      // manually opened/clicked festival page slowly (past `userGestureGraceMs`, or
      // when the navigation was not gesture-tracked), the previous identity is
      // still the bare route and that heuristic would auto-share a manual detour
      // (and pause non-sharers) without proof it came from the shared video. The
      // cost is that an autoplay-next whose page bridge resolves only after the
      // player already advanced past the shared video — and which left no natural-
      // end marker — is not auto-shared; that ambiguous case is indistinguishable
      // from a manual detour, so we err on the side of not hijacking the room.
      const navigatedFromSharedVideo =
        navigatedFromSharedVideoEnd ||
        (previousNormalizedPageUrl !== null &&
          (previousNormalizedPageUrl === effectiveSharedUrl ||
            previousNormalizedPageUrl === previousPendingAutoShareTargetUrl));
      // No gesture exemption exists any more. It used to let a seek-to-end
      // through this gate, but `gestureRefutesNaturalEnd` now refuses the marker
      // for ANY gesture in its window — and a gesture recent enough to satisfy
      // `hadRecentUserGesture` (~1.2s) is necessarily inside that window (~10s),
      // so a surviving marker already implies no recent gesture. The two
      // conditions cannot disagree, which is why this is a plain `&&`.
      const shouldTreatAsAutoplay =
        !hadRecentUserGesture &&
        navigatedFromSharedVideo &&
        activeSharedUrl !== null &&
        nextNormalizedPageUrl !== null;
      const shouldPauseNonSharerAutoplay =
        shouldTreatAsAutoplay && !isLocalSharedSource;
      // User-driven local browsing that lands on a non-shared video: either the
      // user manually navigated here (recent gesture), or a local detour the user
      // was already explicitly watching auto-advanced to the next video. The fresh
      // page is still suppressed (load paused) like any non-shared arrival — the
      // navigation gesture is intent to *open* the page, not to start playback —
      // and the user's own later play gesture is what re-authorises it.
      const isUserDrivenLocalNavigation =
        !shouldTreatAsAutoplay &&
        (hadRecentUserGesture ||
          (previousNormalizedPageUrl !== null &&
            previousNormalizedPageUrl ===
              previousExplicitNonSharedPlaybackUrl));

      if (shouldTreatAsAutoplay && isLocalSharedSource) {
        args.runtimeState.explicitNonSharedPlaybackUrl = nextNormalizedPageUrl;
        // Undo the binding's "load paused" hold on this very page. Authorizing the
        // URL (above) only stops a FUTURE pause; the one that already happened
        // must be reverted here, or the sharer auto-shares a paused video ~900ms
        // later and the whole room stops on it — the tab is the room's source, so
        // nobody is left playing.
        //
        // Gated on the hold naming this exact page, so it can only ever revert a
        // pause this controller's own arrival caused. `shouldTreatAsAutoplay`
        // already excludes a recent user gesture, so a manual pause cannot be
        // standing here either — and a pause the user makes AFTER this point sets
        // no hold and is untouched.
        // The hold naming this page is the whole condition — deliberately NOT
        // "and the element is currently paused". The binding arms the hold
        // synchronously on `play` but performs the pause in a `setTimeout`, so
        // whether it has landed by the time we get here is a race we lose about
        // as often as we win: reading `paused` picks the wrong branch on the
        // half where the pause is still queued, and the queued pause then stops
        // a video we just declared playing. `play()` on an already-playing
        // element is a no-op, so calling it unconditionally costs nothing and
        // covers both halves; the queued pause is handled on its own side, by
        // re-checking `explicitNonSharedPlaybackUrl` before it fires.
        if (previousAutoplayHoldUrl === nextNormalizedPageUrl) {
          args.runtimeState.intendedPlayState = "playing";
          args.runtimeState.pauseHoldUntil = 0;
          const heldVideo = args.getVideoElement();
          if (heldVideo) {
            args.debugLog(
              `Resumed sharer autoplay-next after load-pause hold ${nextNormalizedPageUrl}`,
            );
            void args.playVideo(heldVideo).catch(() => {
              args.debugLog(
                `Could not resume sharer autoplay-next ${nextNormalizedPageUrl}; the room will follow the paused state`,
              );
            });
          }
        }
        // Advance FROM the room's confirmed shared video (`activeSharedUrl`), not
        // the page we navigated from. A multi-part / chained autoplay that outruns
        // room confirmation (A→B→C→D before any `room:state` returns) can't replay
        // the intermediate videos — once the tab moves past B/C the background's
        // tab-resolution check rejects them — so the room must jump straight to the
        // latest video the sharer is actually on. The auto-share controller already
        // collapses rapid navigations to the latest target via supersede; pairing
        // that target with the room's confirmed video as `previousSharedUrl` lets
        // the background advance the room directly to it (room A → latest). In the
        // normal single-step case `navigatedFromSharedVideo` guarantees
        // `previousNormalizedPageUrl === activeSharedUrl`, so this is unchanged.
        //
        // `activeSharedUrl` is the anchor as of *now*. If a step our own chain
        // already sent confirms during the settle window, the room moves to it
        // while this anchor goes stale; the auto-share controller re-anchors to the
        // live shared video, but only when it is one of its own sent targets — so
        // an unrelated video the room moved to (e.g. a manual share confirmed in
        // the same window) is never adopted and the stale auto-share is correctly
        // skipped as moved-on. `previousPendingAutoShareTargetUrl` tells the
        // controller whether this is a chained step (continue the lineage) or a
        // fresh start (reset it).
        args.scheduleAutoShareNextVideo?.({
          previousSharedUrl: activeSharedUrl,
          nextNormalizedPageUrl,
          previousAutoShareTargetUrl: previousPendingAutoShareTargetUrl,
        });
        // Remember this target so the next chained autoplay (next → next+1) is
        // recognised as a sharer autoplay even before the room confirms it.
        args.runtimeState.pendingAutoShareTargetUrl = nextNormalizedPageUrl;
        // When the room's share is still a bare festival route (its `room:state`
        // has not yet confirmed a concrete next video), keep the resolved anchor
        // advancing to the latest auto-shared target so a further same-page
        // autoplay (B→C) still resolves a stable `effectiveSharedUrl` and chains.
        if (
          activeSharedUrl !== null &&
          isUnstableSharedVideoUrl(activeSharedUrl)
        ) {
          args.runtimeState.resolvedSharedVideoUrl = nextNormalizedPageUrl;
        }
      } else if (shouldPauseNonSharerAutoplay || isUserDrivenLocalNavigation) {
        // Arriving at a non-shared video while in a room: suppress the page-load
        // autoplay so the tab does not run off playing a video the room is not on.
        // This covers both a non-sharer's autoplay-next AND the user manually
        // opening/clicking a non-shared video (recent gesture, or an auto-advance
        // off a non-shared video they were already watching) — in every case the
        // fresh page should load PAUSED. Deliberately do NOT pre-authorise it as
        // explicit local playback: a subsequent *manual* play (a new gesture on
        // this page) is still allowed via `preAuthorizeExplicitNonSharedPlay` in
        // the binding, so the user keeps full control; only the unsolicited
        // auto-start is held. Mark the page so the binding also force-pauses a
        // delayed `play` here after the pause hold expires (slow SPA load/ad).
        args.runtimeState.intendedPlayState = "paused";
        args.runtimeState.nonSharerAutoplayHoldUrl = nextNormalizedPageUrl;
        // Drop any stale explicit-playback authorization for this URL from an
        // earlier visit. The navigation reset above (`explicitNonSharedPlaybackUrl
        // = null`) already clears it on the way in, so this is belt-and-suspenders:
        // it keeps the "fresh arrival loads paused, never pre-authorized" invariant
        // local to this branch, so a leftover authorization can never let
        // `forcePauseOnNonSharedPage` wave through the page-load autoplay once the
        // bridge resolves this URL. A subsequent *manual* play re-authorizes via
        // the binding's gesture path.
        args.runtimeState.explicitNonSharedPlaybackUrl = null;
        args.activatePauseHold(args.initialRoomStatePauseHoldMs);
        const video = args.getVideoElement();
        if (video && !video.paused) {
          args.debugLog(
            `Suppressed autoplay to non-shared video ${nextPageUrl}`,
          );
          forcePauseVideo({
            runtimeState: args.runtimeState,
            video,
            getMonotonicNow: monotonicNow,
            pause: args.pauseVideo,
          });
        }
      }
      // For the local-sharer auto-share and the unclassified case, clear any pause
      // hold inherited from the previously shared video. The suppression branch
      // above (non-sharer autoplay / user-driven arrival) keeps the freshly armed
      // hold so a delayed play event is still stopped.
      if (!shouldPauseNonSharerAutoplay && !isUserDrivenLocalNavigation) {
        args.runtimeState.pauseHoldUntil = 0;
      }
      // DIAGNOSTIC: the previous single message could not tell whether the
      // auto-share branch actually ran (it logged "skipping autoplay
      // suppression" for both the scheduled-auto-share case and the
      // user-driven/no-op case). Spell out the decision inputs so a failed
      // auto-continue can be traced to the exact false condition.
      const navOutcome = shouldPauseNonSharerAutoplay
        ? "holding paused state (non-sharer autoplay)"
        : shouldTreatAsAutoplay && isLocalSharedSource
          ? "scheduled auto-share"
          : isUserDrivenLocalNavigation
            ? "holding paused state (user-driven non-shared navigation)"
            : "no autoplay branch taken, no auto-share";
      args.debugLog(
        `Nav decision to ${nextPageUrl}: ${navOutcome} ` +
          `[autoplay=${shouldTreatAsAutoplay} localSharer=${isLocalSharedSource} ` +
          `navFromShared=${navigatedFromSharedVideo} navFromSharedEnd=${navigatedFromSharedVideoEnd} gestureRefutedEnd=${gestureRefutesNaturalEnd} recentGesture=${hadRecentUserGesture} ` +
          `prevPage=${previousNormalizedPageUrl} activeShared=${activeSharedUrl} ` +
          `prevAutoShareTarget=${previousPendingAutoShareTargetUrl}]`,
      );
      void args.hydrateRoomState();
      return;
    }

    // The navigated page may be the shared video, so suppress autoplay through
    // the navigation/hydration window until room state confirms playback.
    // Pause an already-playing video immediately too: waiting for a later
    // `play` event is not enough because it never fires for a video that is
    // already playing when navigation completes.
    args.runtimeState.hasReceivedInitialRoomState = false;
    args.runtimeState.pendingRoomStateHydration = true;
    args.runtimeState.intendedPlayState = "paused";
    args.activatePauseHold(args.initialRoomStatePauseHoldMs);
    args.debugLog(
      `Detected in-room navigation to ${nextPageUrl}, waiting for room state`,
    );
    const video = args.getVideoElement();
    if (video && !video.paused) {
      args.debugLog(
        `Suppressed autoplay immediately after in-room navigation to ${nextPageUrl}`,
      );
      forcePauseVideo({
        runtimeState: args.runtimeState,
        video,
        getMonotonicNow: monotonicNow,
        pause: args.pauseVideo,
      });
    }
    void args.hydrateRoomState();
  }

  return {
    start() {
      handlePotentialNavigation();
      if (navigationWatchTimer === null) {
        navigationWatchTimer = window.setInterval(
          handlePotentialNavigation,
          args.intervalMs,
        );
      }
    },
    notifyNavigation() {
      handlePotentialNavigation();
    },
    destroy() {
      destroyed = true;
      pendingNaturalEndNavigationWait = null;
      if (navigationWatchTimer !== null) {
        window.clearInterval(navigationWatchTimer);
        navigationWatchTimer = null;
      }
    },
  };
}
