import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";

import type { BrowserContext } from "playwright-core";
import { attachClient, client } from "../../../bench/spike/browser.mjs";
import { dispose } from "../../../bench/spike/runtime.mjs";
import type { Run } from "./run.js";
import { validateBuild, type Build } from "./build.js";
import type { Diagnostics } from "./artifacts.js";

type Action = Awaited<ReturnType<Awaited<ReturnType<typeof client>>["popup"]>>;
type PopupTarget =
  | { kind: "action"; action: Action }
  | { kind: "tab"; close: () => Promise<void> };

export interface PopupView {
  room: string;
  joined: boolean;
  connected: boolean;
  members: string[];
  video: string | null;
  owner: string | null;
}
export class PopupPage {
  constructor(private target: PopupTarget) {}
  private async operate(name: string, work: (popup: Action) => Promise<void>) {
    const target = this.target;
    if (target.kind !== "action")
      throw Error("popup.html: " + name + " requires an action popup");
    try {
      await work(target.action);
    } catch (cause) {
      const state = await target.action
        .read(
          "document.querySelector('#room-panel-idle')?.hidden ? 'joined' : 'idle'",
        )
        .catch(() => "closed");
      throw Error("action popup: " + name + " failed, state=" + state, {
        cause,
      });
    }
  }
  async configure(url: string) {
    await this.operate("configure", async (popup) => {
      await popup.configure(url);
      // A reopened popup can still be served by the same worker's memory.
      if (!(await this.saved(url))) throw Error("server address not persisted");
    });
  }
  async code(): Promise<string> {
    if (this.target.kind !== "action") throw Error("Requires action popup");
    return this.target.action.read(
      "document.querySelector('#room-status').textContent",
    );
  }
  async create() {
    await this.operate("create", async (popup) => {
      await popup.click("#create-room");
      await popup.check(
        "!document.querySelector('#room-panel-joined').hidden && document.querySelector('#server-status').classList.contains('is-connected')",
        "joined",
      );
    });
  }
  async confirmJoined() {
    if (this.target.kind !== "action") return false;
    return this.target.action.read(
      "!document.querySelector('#room-panel-joined').hidden && document.querySelectorAll('.member-chip').length===1",
    );
  }
  // Read the same reply used by the copy button. A local run must never
  // read or replace the developer's Windows clipboard.
  async inviteFromPopup(): Promise<string> {
    if (this.target.kind !== "action") throw Error("Requires action popup");
    const token = await this.target.action.read(
      'chrome.runtime.sendMessage({type:"popup:get-state"}).then(r=>r?.type==="background:state" && r.payload.joinToken)',
    );
    if (typeof token !== "string" || !token) throw Error("Missing invite");
    return (await this.code()) + ":" + token;
  }
  async copyInvite() {
    if (this.target.kind !== "action")
      throw Error("Copy needs an action popup");
    const p = this.target.action;
    await p.click("#copy-room");
    await p.check(
      "document.querySelector('#copy-room').classList.contains('success-button')",
      "copy invite",
    );
    const invite: string = await p.read("navigator.clipboard.readText()");
    if (
      !invite.startsWith((await this.code()) + ":") ||
      invite.split(":").length !== 2
    )
      throw Error("Unexpected clipboard value");
    return invite;
  }
  async join(invite: string) {
    await this.operate("join", async (p) => {
      await p.fill("#room-code", invite);
      await p.click("#join-room");
      // An existing share opens a tab and closes this popup on join.
    });
  }
  async leave() {
    await this.operate("leave", async (p) => {
      await p.click("#leave-room");
      await p.check(
        "!document.querySelector('#room-panel-idle').hidden",
        "member left",
      );
    });
  }
  async view(): Promise<PopupView> {
    if (this.target.kind !== "action") throw Error("Requires action popup");
    return this.target.action.read(`(()=>{
      const el=id=>document.getElementById(id);
      return {room:el('room-status').textContent,joined:!el('room-panel-joined').hidden,connected:el('server-status').classList.contains('is-connected'),
        members:[...el('member-list').children].map(chip=>chip.textContent.replace(/^(?:Me|我) \\((.*)\\)$/,'$1')),
        video:el('shared-video-card').disabled?null:el('shared-video-meta').textContent,
        owner:el('shared-video-owner').hidden?null:el('shared-video-owner').textContent
      }
    })()`);
  }
  private action() {
    if (this.target.kind !== "action") throw Error("Needs an action popup");
    return this.target.action;
  }
  documentId() {
    return this.action().documentId;
  }
  async clearError(): Promise<boolean> {
    return this.action().read(
      "document.querySelector('#status-message').hidden",
    );
  }
  async errorText(): Promise<string> {
    return this.action().read(
      "(()=>{const e=document.querySelector('#status-message');return e&&!e.hidden?e.textContent||'':''})()",
    );
  }
  async announcement(): Promise<{
    visible: boolean;
    message: string;
    meta: string;
    warning: boolean;
    info: boolean;
  }> {
    return this.action().read(`(()=>{
      const banner=document.querySelector('#announcement-banner');
      const message=document.querySelector('#announcement-message');
      const meta=document.querySelector('#announcement-meta');
      const visible=(el,minWidth,minHeight)=>{
        if(!el||el.hidden)return false;
        const style=getComputedStyle(el);
        const rect=el.getBoundingClientRect();
        if(style.display==='none'||style.visibility==='hidden'||style.visibility==='collapse'||Number(style.opacity)===0||rect.width<minWidth||rect.height<minHeight)return false;
        return typeof el.checkVisibility!=='function'||el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
      };
      return {
        visible: visible(banner,1,1)&&visible(message,20,10)&&(message?.textContent?.trim().length??0)>0,
        message: message?.textContent ?? '',
        meta: !!meta && !meta.hidden ? meta.textContent ?? '' : '',
        warning: !!banner && banner.classList.contains('is-warning'),
        info: !!banner && banner.classList.contains('is-info'),
      };
    })()`);
  }
  async dismissAnnouncement() {
    await this.action().click("#announcement-dismiss");
  }
  async badgeText(): Promise<string> {
    return this.action().read("chrome.action.getBadgeText({})");
  }
  async badgeColor(): Promise<string> {
    return this.action().read(
      "chrome.action.getBadgeBackgroundColor({}).then(c=>Array.isArray(c)?'#'+[c[0],c[1],c[2]].map(x=>Number(x).toString(16).padStart(2,'0')).join(''):String(c))",
    );
  }
  async retried(): Promise<boolean> {
    return this.action().read(
      "(document.querySelector('#debug-logs').textContent.match(/Reconnect scheduled/g)||[]).length>=2",
    );
  }
  async superseded(): Promise<boolean> {
    return this.action().read(
      "document.querySelector('#debug-logs').textContent.includes('Dropped superseded room state')",
    );
  }
  async bindingCleared(): Promise<boolean> {
    return this.action().read(
      "document.querySelector('#debug-logs').textContent.includes('Cleared shared tab binding for closed tab')",
    );
  }
  async sharedTitle(): Promise<string> {
    return this.action().read(
      "document.querySelector('#shared-video-title').textContent",
    );
  }
  async saved(url: string): Promise<boolean> {
    return this.action().read(
      `chrome.storage.local.get("bili-syncplay-profile").then(x=>x["bili-syncplay-profile"]?.serverUrl===${JSON.stringify(url)})`,
    );
  }
  async beginCreate() {
    await this.action().click("#create-room");
  }
  async setting(): Promise<boolean> {
    return this.action().read(
      "document.querySelector('#page-share-button-enabled').checked",
    );
  }
  async savedButton(enabled: boolean): Promise<boolean> {
    return this.action().read(
      `chrome.storage.local.get("bili-syncplay-profile").then(x=>x["bili-syncplay-profile"]?.pageShareButtonEnabled===${enabled})`,
    );
  }
  async advanced(open: boolean) {
    const p = this.action();
    const previous = await p.read("document.querySelector('details').open");
    await p.click("summary");
    await p.check(
      `document.querySelector("details").open===${open} && ["server-url","debug-logs","page-share-button-enabled"].every(id=>document.getElementById(id).checkVisibility()===${open})`,
      "advanced panel",
    );
    return previous !== open;
  }
  async advancedHidden(): Promise<boolean> {
    return this.action().read(
      "['server-url','page-share-button-enabled','debug-logs'].every(id=>!document.getElementById(id).checkVisibility())",
    );
  }
  async setButton(enabled: boolean) {
    const p = this.action();
    await p.click("label.toggle-row");
    await p.check(
      `document.querySelector('#page-share-button-enabled').checked===${enabled}`,
      "setting changed",
    );
  }
  async save(input: string) {
    const p = this.action();
    await p.fill("#server-url", input);
    const actual: string = await p.read(
      "document.querySelector('#server-url').value",
    );
    const send = () => p.click("#save-server-url");
    if (input === input.trim()) await send();
    else if (!(await p.inspectAddress(send, input.trim())))
      throw Error("Incorrect outgoing server URL");
    return actual;
  }
  async addressValue(): Promise<string> {
    return this.action().read("document.querySelector('#server-url').value");
  }
  async adjusted(value: string) {
    const p = this.action();
    await p.check(
      `document.querySelector('#server-url').value===${JSON.stringify(value)} && document.querySelector('#status-message').textContent.includes(${JSON.stringify(value)})`,
      "adjusted server address",
    );
    return p.read(
      "document.querySelector('#status-message').checkVisibility() && /已调整|adjusted/i.test(document.querySelector('#status-message').textContent)",
    );
  }
  async error(pattern: RegExp) {
    const p = this.action();
    await p.check(
      `document.querySelector('#status-message').checkVisibility() && ${pattern}.test(document.querySelector('#status-message').textContent)`,
      "error message",
    );
  }
  async joinEnter(value: string) {
    const p = this.action();
    await p.fill("#room-code", value);
    await p.call("Input.dispatchKeyEvent", {
      type: "keyDown",
      code: "Enter",
      key: "Enter",
      windowsVirtualKeyCode: 13,
    });
    await p.call("Input.dispatchKeyEvent", {
      type: "keyUp",
      code: "Enter",
      key: "Enter",
      windowsVirtualKeyCode: 13,
    });
  }
  async copyLogs() {
    const p = this.action();
    await p.click("#copy-logs");
    await p.check(
      "document.querySelector('#copy-logs').classList.contains('success-button')",
      "copy logs",
    );
    return p.read(
      "navigator.clipboard.readText().then(text=>text.includes('Server URL updated')&&text.includes('[background]'))",
    );
  }
  async expectUnavailable() {
    const p = this.action();
    return (
      (await p.inspectVideo(() => p.click("#share-current-video"))) === null
    );
  }
  async inspectShare(videoId: string, title: string) {
    const p = this.action();
    const video = await p.inspectVideo(() =>
      p.confirm(() => p.click("#share-current-video"), false),
    );
    return video?.videoId === videoId && video.title === title;
  }
  async decideShare(accept: boolean) {
    const p = this.action();
    await p.confirm(() => p.click("#share-current-video"), accept);
  }
  async pending() {
    return this.action().read(
      "['create-room','join-room','room-code'].every(id=>document.getElementById(id).disabled)",
    );
  }

  async share() {
    await this.operate("share", (popup) => popup.click("#share-current-video"));
  }
  async openShared() {
    await this.operate("open shared", (popup) =>
      popup.click("#shared-video-card"),
    );
  }
  async close() {
    if (this.target.kind === "tab") await this.target.close();
    else return this.target.action.close();
  }
}

export type PairLauncher = (
  run: Run,
  dir: string,
  role: "owner" | "member",
) => Promise<{ context: BrowserContext; profile: string }>;

export async function browserClient(
  run: Run,
  build: Build,
  bootstrap: string,
  ca: string | undefined,
  role: "owner" | "member",
  diagnostics: Diagnostics,
  launch?: PairLauncher,
) {
  await validateBuild(run, build, "chrome", bootstrap);
  const clean: (() => Promise<void>)[] = [];
  const external = await launch?.(run, build.dir, role);
  const home = external
    ? undefined
    : await mkdtemp(join(run.runtime, role + "-"));
  run.defer(() => dispose(clean));
  const browser = external
    ? await attachClient(
        external.context,
        external.profile,
        build.dir,
        clean,
        bootstrap,
      )
    : await client(home, build.dir, ca, false, clean, bootstrap);
  await diagnostics.watch(browser.context, role);
  const open = async (url: string) => {
    const action = await browser.popup(url);
    diagnostics.notePopup();
    return new PopupPage({ kind: "action", action });
  };
  return {
    origin: browser.origin,
    context: browser.context,
    get page() {
      return browser.page;
    },
    async receive(action: () => Promise<void>) {
      const [page] = await Promise.all([
        browser.context.waitForEvent("page"),
        action(),
      ]);
      browser.page = page;
    },
    async configureAndReopen(url: string) {
      const popup = await open(bootstrap);
      await popup.configure(url);
      await popup.close();
      // Check the visible state independently after the storage check.
      return open(url);
    },
    active: browser.active,
    stop: browser.stop,
    async reopenProfile(url: string) {
      if (!home) throw Error("Profile reuse is disabled");
      await browser.context.close();
      const fresh = await client(home, build.dir, undefined, false, clean, url);
      return new PopupPage({ kind: "action", action: await fresh.popup(url) });
    },
    async closeShared() {
      const ordinary = await browser.context.newPage();
      await browser.page.close();
      browser.page = ordinary;
    },
    activePopup: browser.popup.bind(browser),
    watchPlayback: browser.watchPlayback,
    open,
    async restart(url: string) {
      const wake = await browser.stop();
      const fresh = await browser.popup(url);
      try {
        const result = await wake(fresh.signals[0]);
        await fresh.check(
          "document.querySelector('#server-status').classList.contains('is-connected') && !document.querySelector('#room-panel-joined').hidden",
          "reconnected",
        );
        return result;
      } finally {
        await fresh.close();
      }
    },
  };
}
