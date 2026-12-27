import {
  decideSharedPlaybackTab,
  rememberSharedSource,
} from "./tab-coordinator";
import type {
  ConnectionState,
  RoomSessionState,
  ShareState,
} from "./runtime-state";

export interface TabController {
  rememberSharedSourceTab(tabId: number | undefined, url: string): void;
  isActiveSharedTab(tabId: number | undefined, url: string): boolean;
  isRememberedSharedSourceTab(tabId: number | undefined): boolean;
  canReclaimSharedSourceTab(tabId: number | undefined): boolean;
  reclaimSharedSourceTabIfUnclaimed(tabId: number | undefined): boolean;
  ensureSharedVideoOpen(): Promise<void>;
  openSharedVideoFromPopup(): Promise<void>;
}

export function createTabController(args: {
  connectionState: ConnectionState;
  roomSessionState: RoomSessionState;
  shareState: ShareState;
  log: (
    scope: "background" | "popup" | "content" | "server",
    message: string,
  ) => void;
  normalizeUrl: (url: string | undefined | null) => string | null;
  bilibiliVideoUrlPatterns: string[];
}): TabController {
  const access = () =>
    args.roomSessionState.session.access(args.connectionState);
  let opening: {
    url: string;
    member: NonNullable<ReturnType<typeof access>["member"]>;
  } | null = null;

  function rememberSharedSourceTab(
    tabId: number | undefined,
    url: string,
  ): void {
    const next = rememberSharedSource({
      currentSharedTabId: args.shareState.sharedTabId,
      tabId,
      url,
    });
    args.shareState.sharedTabId = next.sharedTabId;
    args.shareState.lastOpenedSharedUrl = next.lastOpenedSharedUrl;
    args.log(
      "background",
      `Shared source tab=${tabId ?? "unknown"} url=${url}`,
    );
  }

  function isActiveSharedTab(tabId: number | undefined, url: string): boolean {
    const { snapshot } = access();
    if (!snapshot) return false;
    const decision = decideSharedPlaybackTab({
      tabId,
      sharedTabId: args.shareState.sharedTabId,
      normalizedRoomUrl: args.normalizeUrl(snapshot.sharedVideo?.url),
      normalizedPayloadUrl: args.normalizeUrl(url),
    });
    args.shareState.sharedTabId = decision.nextSharedTabId;

    if (decision.reason === "accepted-first") {
      args.log("background", `Accepted first shared playback tab=${tabId}`);
    } else if (decision.reason === "room-mismatch") {
      args.log(
        "background",
        `Ignored playback from shared tab ${tabId} because url no longer matches room`,
      );
    } else if (
      decision.reason === "ignored-non-shared" &&
      decision.nextSharedTabId !== null
    ) {
      args.log("background", `Ignored playback from non-shared tab ${tabId}`);
    }

    return decision.accepted;
  }

  function isRememberedSharedSourceTab(tabId: number | undefined): boolean {
    return tabId !== undefined && args.shareState.sharedTabId === tabId;
  }

  /**
   * Re-claim the shared source tab when the binding is currently unset (e.g. an
   * MV3 service worker restart dropped the in-memory `sharedTabId` while room
   * state was restored). Only claims an unbound slot — if `sharedTabId` already
   * points at a different tab this is a no-op so a non-source tab cannot hijack
   * the binding. Callers must first confirm the sender is the room's sharer and
   * the room is still on the scheduled video.
   */
  // Whether `reclaimSharedSourceTabIfUnclaimed` would succeed for this tab right
  // now, without mutating the binding. The handler uses this to admit an
  // auto-share from an as-yet-unbound source tab (after an MV3 restart) while
  // deferring the actual re-claim until the payload validates the scheduled
  // next video — so a tab that never validates cannot strand the binding.
  function canReclaimSharedSourceTab(tabId: number | undefined): boolean {
    return tabId !== undefined && args.shareState.sharedTabId === null;
  }

  function reclaimSharedSourceTabIfUnclaimed(
    tabId: number | undefined,
  ): boolean {
    if (tabId === undefined || args.shareState.sharedTabId !== null) {
      return false;
    }
    args.shareState.sharedTabId = tabId;
    args.log(
      "background",
      `Re-claimed shared source tab=${tabId} after a lost binding`,
    );
    return true;
  }

  async function openSharedVideo(fromPopup: boolean): Promise<void> {
    const { member, snapshot } = access();
    const url = snapshot?.sharedVideo?.url;
    if (!member || !url) return;
    if (
      !fromPopup &&
      (args.shareState.lastOpenedSharedUrl === url ||
        (opening?.url === url && opening.member === member))
    )
      return;

    // A later open or a new membership can supersede the tab lookup even
    // when the replacement uses the same room code and URL.
    const operation = { member, url };
    opening = operation;
    function current() {
      const live = access();
      return (
        opening === operation &&
        live.member === member &&
        live.snapshot?.sharedVideo?.url === url
      );
    }
    // onRemoved can clear the binding before get/update settles. A free
    // slot permits fallback, while a new owner must keep its binding.
    function available(previous: number | null) {
      const bound = args.shareState.sharedTabId;
      return current() && (bound === null || bound === previous);
    }
    async function reuse(id: number, matched: boolean) {
      try {
        if (matched) {
          await chrome.tabs.update(id, { active: true });
        } else {
          const existing = await chrome.tabs.get(id);
          if (!current() || args.shareState.sharedTabId !== id) return false;
          if (args.normalizeUrl(existing.url) !== args.normalizeUrl(url))
            await chrome.tabs.update(id, { url, active: true });
        }
        if (!current() || args.shareState.sharedTabId !== id) return false;
        args.shareState.lastOpenedSharedUrl = url;
        args.log("background", `Reusing tab ${id} for shared video`);
        return true;
      } catch {
        if (current() && args.shareState.sharedTabId === id)
          args.shareState.sharedTabId = null;
        return false;
      }
    }
    try {
      const bound = args.shareState.sharedTabId;
      if (!fromPopup && bound !== null) {
        if (await reuse(bound, false)) return;
        if (!available(null)) return;
      }

      const beforeQuery = args.shareState.sharedTabId;
      const candidates = await chrome.tabs.query({
        url: args.bilibiliVideoUrlPatterns,
      });
      if (!available(beforeQuery)) return;
      const matched = candidates.find(
        (tab) => args.normalizeUrl(tab.url) === args.normalizeUrl(url),
      );
      if (matched?.id !== undefined) {
        args.shareState.sharedTabId = matched.id;
        if (await reuse(matched.id, true)) return;
        if (!available(null)) return;
      }
      const beforeCreate = args.shareState.sharedTabId;
      const created = await chrome.tabs.create({ url, active: true });
      if (!available(beforeCreate)) return;
      args.shareState.sharedTabId = created.id ?? null;
      args.shareState.lastOpenedSharedUrl = url;
      args.log(
        "background",
        `Opened shared video in new tab ${args.shareState.sharedTabId ?? "unknown"}`,
      );
    } finally {
      if (opening === operation) opening = null;
    }
  }

  return {
    rememberSharedSourceTab,
    isActiveSharedTab,
    isRememberedSharedSourceTab,
    canReclaimSharedSourceTab,
    reclaimSharedSourceTabIfUnclaimed,
    ensureSharedVideoOpen: () => openSharedVideo(false),
    openSharedVideoFromPopup: () => openSharedVideo(true),
  };
}
