export interface PopupRefs {
  announcementBanner: HTMLElement;
  announcementMessage: HTMLElement;
  announcementMeta: HTMLElement;
  announcementDismissButton: HTMLButtonElement;
  serverStatus: HTMLElement;
  roomStatus: HTMLElement;
  membersStatus: HTMLElement;
  message: HTMLElement;
  roomPanelSession: HTMLElement;
  roomPanelJoined: HTMLElement;
  roomPanelRejoining: HTMLElement;
  roomPanelIdle: HTMLElement;
  roomCodeInput: HTMLInputElement;
  copyRoomButton: HTMLButtonElement;
  shareCurrentVideoButton: HTMLButtonElement;
  sharedVideoCard: HTMLButtonElement;
  sharedVideoTitle: HTMLElement;
  sharedVideoMeta: HTMLElement;
  sharedVideoOwner: HTMLElement;
  logs: HTMLElement;
  memberList: HTMLElement;
  copyLogsButton: HTMLButtonElement;
  pageShareButtonEnabledInput: HTMLInputElement;
  serverUrlInput: HTMLInputElement;
  saveServerUrlButton: HTMLButtonElement;
  debugMemberStatus: HTMLElement;
  retryStatusValue: HTMLElement;
  retryStatusCount: HTMLElement;
  clockStatus: HTMLElement;
  createRoomButton: HTMLButtonElement;
  joinRoomButton: HTMLButtonElement;
  leaveRoomButton: HTMLButtonElement;
}

export function collectPopupRefs(): PopupRefs {
  return {
    announcementBanner: getById("announcement-banner"),
    announcementMessage: getById("announcement-message"),
    announcementMeta: getById("announcement-meta"),
    announcementDismissButton: getById(
      "announcement-dismiss",
    ) as HTMLButtonElement,
    serverStatus: getById("server-status"),
    roomStatus: getById("room-status"),
    membersStatus: getById("members-status"),
    message: getById("status-message"),
    roomPanelSession: getById("room-panel-session"),
    roomPanelJoined: getById("room-panel-joined"),
    roomPanelRejoining: getById("room-panel-rejoining"),
    roomPanelIdle: getById("room-panel-idle"),
    roomCodeInput: getById("room-code") as HTMLInputElement,
    copyRoomButton: getById("copy-room") as HTMLButtonElement,
    shareCurrentVideoButton: getById(
      "share-current-video",
    ) as HTMLButtonElement,
    sharedVideoCard: getById("shared-video-card") as HTMLButtonElement,
    sharedVideoTitle: getById("shared-video-title"),
    sharedVideoMeta: getById("shared-video-meta"),
    sharedVideoOwner: getById("shared-video-owner"),
    logs: getById("debug-logs"),
    memberList: getById("member-list"),
    copyLogsButton: getById("copy-logs") as HTMLButtonElement,
    pageShareButtonEnabledInput: getById(
      "page-share-button-enabled",
    ) as HTMLInputElement,
    serverUrlInput: getById("server-url") as HTMLInputElement,
    saveServerUrlButton: getById("save-server-url") as HTMLButtonElement,
    debugMemberStatus: getById("member-status"),
    retryStatusValue: getById("retry-status-value"),
    retryStatusCount: getById("retry-status-count"),
    clockStatus: getById("clock-status"),
    createRoomButton: getById("create-room") as HTMLButtonElement,
    joinRoomButton: getById("join-room") as HTMLButtonElement,
    leaveRoomButton: getById("leave-room") as HTMLButtonElement,
  };
}

function getById(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing popup element: ${id}`);
  }
  return node;
}
