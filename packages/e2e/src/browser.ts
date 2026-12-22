import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";

import { client } from "../../../bench/spike/browser.mjs";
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
      const persisted = await popup.read(
        `chrome.storage.local.get("bili-syncplay-profile").then(data=>data["bili-syncplay-profile"]?.serverUrl===${JSON.stringify(url)})`,
      );
      if (!persisted) throw Error("server address not persisted");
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
    else await this.target.action.close();
  }
}

export async function browserClient(
  run: Run,
  build: Build,
  bootstrap: string,
  ca: string | undefined,
  role: "owner" | "member",
  diagnostics: Diagnostics,
) {
  await validateBuild(run, build, "chrome", bootstrap);
  const clean: (() => Promise<void>)[] = [];
  const home = await mkdtemp(join(run.runtime, role + "-"));
  run.defer(() => dispose(clean));
  const browser = await client(home, build.dir, ca, false, clean, bootstrap);
  await diagnostics.watch(browser.context, role);
  const open = async (url: string) =>
    new PopupPage({ kind: "action", action: await browser.popup(url) });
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
