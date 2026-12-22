import type { BrowserContext, Page } from "playwright-core";
import { until } from "../../../bench/spike/runtime.mjs";

const pages = [
  "video",
  "multi-p",
  "bangumi-ep",
  "bangumi-ss",
  "festival",
  "watchlater-list",
  "watchlater-medialist",
  "favorites-list",
  "favorites-medialist",
  "collection-list",
  "collection-medialist",
] as const;
export type RouteKind = (typeof pages)[number];
export interface Video {
  kind: RouteKind;
  url: string;
  title: string;
  bvid: string;
  cid: number;
  epId?: number;
}
export const videos: Video[] = pages.map((kind, i) => {
  const bvid = "BV1xx411c7" + String(10 + i),
    cid = 501 + i;
  const epId = kind.startsWith("bangumi") ? 700 + i : undefined;
  let path: string;
  switch (kind) {
    case "video":
      path = "video/" + bvid;
      break;
    case "multi-p":
      path = "video/" + bvid + "?p=2";
      break;
    case "bangumi-ep":
      path = "bangumi/play/ep" + epId;
      break;
    case "bangumi-ss":
      path = "bangumi/play/ss" + cid;
      break;
    case "festival":
      path = "festival/test";
      break;
    default: {
      const segment = kind.startsWith("watchlater")
        ? "watchlater"
        : kind.startsWith("favorites")
          ? "ml123"
          : "123";
      path =
        (kind.endsWith("-list") ? "list/" : "medialist/play/") +
        segment +
        "?bvid=" +
        bvid;
    }
  }
  return {
    kind,
    bvid,
    cid,
    epId,
    url: "https://www.bilibili.com/" + path,
    title: "Local " + kind,
  };
});

type Options = {
  joiningPlayback?: boolean;
  unmuted?: boolean;
  delayMetadata?: boolean;
};
export function markup(video: Video, clip: string, options: Options = {}) {
  const muted = !options.unmuted;
  // Only generated data belongs in this page. The extension reads these
  // globals through its normal page bridge, in a separate execution world.
  const records = JSON.stringify(videos).replaceAll("<", "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>Local</title>
 <h1></h1><div class="bpx-player-container">
 <video ${muted ? "muted" : ""} playsinline preload="auto"></video>
 <button id="play">Play</button><button id="pause">Pause</button>
 <button id="seek">Seek</button><button id="rate">Rate</button>
 </div>
 <script>
 const catalog=${records}, media=URL.createObjectURL(new Blob([Uint8Array.from(atob("${clip}"),c=>c.charCodeAt(0))],{type:"video/webm"}));
 let current, next, holding=${Boolean(options.delayMetadata)};
 const player=()=>document.querySelector("video");
 const audit=window.audit={mounts:[],plays:0,events:[]};
 function mount(el){
  el.muted=${muted};
  audit.mounts.push({muted:el.muted,attribute:el.defaultMuted,activated:navigator.userActivation.hasBeenActive});
  for(const event of ["waiting","playing","canplay","pause","ended","play","seeked","ratechange"]) el.addEventListener(event,()=>{
   audit.events.push(event);
   if(event==="play")audit.plays++;
   if(event==="ended" && next){const k=next;next=null;navigate(k)}
  });
  if(!holding)el.src=media;
 }
 function identity(k){
  current=catalog.find(item=>item.kind===k);
  document.title=document.querySelector("h1").textContent=current.title;
  window.__INITIAL_STATE__={videoInfo:current,epInfo:current.epId?current:undefined};
 }
 function replace(){
  const el=player().cloneNode(false);
  el.removeAttribute("src");mount(el);player().replaceWith(el);
 }
 function navigate(k){identity(k);history.pushState({},"",current.url);replace()}
 identity(${JSON.stringify(video.kind)});mount(player());
 for(const [name,fn] of Object.entries({play:()=>player().play(),pause:()=>player().pause(),seek:()=>player().currentTime+=5,rate:()=>player().playbackRate=1.5})) document.getElementById(name).onclick=fn;
 window.fixture={navigate,replace,autoNext:k=>next=k,release(){holding=false;player().src=media},buffer:on=>player().dispatchEvent(new Event(on?"waiting":"canplay"))};
 </script>`;
}

export async function routeSite(
  context: BrowserContext,
  clip: string,
  endpoint: string,
  options: Options = {},
) {
  const allowed = new URL(endpoint.replace(/^ws/, "http")).origin;
  await context.route(/^https?:/, (route) => {
    const url = new URL(route.request().url());
    if (url.origin === allowed) return route.continue();
    if (
      url.origin === "https://api.bilibili.com" &&
      url.pathname === "/x/web-interface/nav"
    )
      return route.fulfill({ json: { code: -101, data: { isLogin: false } } });
    const video = videos.find((v) => v.url === url.href);
    if (!video) return route.abort();
    return route.fulfill({
      contentType: "text/html",
      body: markup(video, clip, options),
    });
  });
}

export class BilibiliPage {
  constructor(readonly page: Page) {}
  async open(video: Video, options: Options = {}) {
    await this.page.goto(video.url);
    await this.ready(video, options);
  }
  async ready(video: Video, options: Options = {}) {
    const session = await this.page.context().newCDPSession(this.page);
    try {
      await until(async () => {
        const { result } = await session.send("Runtime.evaluate", {
          expression: `window.__biliSyncplayNavHooked__ && Array.from(document.body.children).some(n=>n.shadowRoot?.querySelector('.share-button')) && window.audit && ({title:document.title,ready:document.querySelector('video')?.readyState,muted:document.querySelector('video')?.muted,mounts:audit.mounts,plays:audit.plays})`,
          returnByValue: true,
          userGesture: false,
        });
        const state = result.value;
        if (!state || state.title !== video.title) return false;
        if (
          (!options.joiningPlayback && state.plays !== 0) ||
          state.muted === !!options.unmuted ||
          !state.mounts.every(
            (m: { muted: boolean; attribute: boolean; activated: boolean }) =>
              m.muted === !options.unmuted &&
              m.attribute === m.muted &&
              !m.activated,
          )
        )
          throw Error("Invalid media precondition on " + video.kind);
        return options.delayMetadata ? state.ready === 0 : state.ready >= 3;
      }, "bridge, media and share button on " + video.kind);
    } finally {
      await session.detach();
    }
  }
  async verifyStart() {
    const cdp = await this.page.context().newCDPSession(this.page);
    try {
      const { result } = await cdp.send("Runtime.evaluate", {
        expression: `audit.plays===0 && audit.mounts.length>0 && document.querySelector('video').muted && !navigator.userActivation.hasBeenActive`,
        userGesture: false,
        returnByValue: true,
      });
      if (result.value !== true)
        throw Error("Unmuted or pre-activated before play");
    } finally {
      await cdp.detach();
    }
  }
  async control(name: "Play" | "Pause" | "Seek" | "Rate") {
    await this.page.getByRole("button", { name, exact: true }).click();
  }
  async fixture(
    action: "release" | "replace" | "navigate" | "autoNext" | "buffer",
    value?: RouteKind | boolean,
  ) {
    const cdp = await this.page.context().newCDPSession(this.page);
    try {
      const { exceptionDetails } = await cdp.send("Runtime.evaluate", {
        expression: `window.fixture[${JSON.stringify(action)}](${JSON.stringify(value)})`,
        userGesture: false,
      });
      if (exceptionDetails) throw Error("Fixture action failed: " + action);
    } finally {
      await cdp.detach();
    }
  }
}
