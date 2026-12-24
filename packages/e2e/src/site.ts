import { routedVideo } from "./routes.js";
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
  // Chromium can preserve sticky activation across same-site navigation.
  // This option is limited to subsequent documents, never the first play.
  revisited?: boolean;
  additional?: string[];
  joiningPlayback?: boolean;
  unmuted?: boolean;
  delayMetadata?: boolean;
  delayCanplay?: boolean;
};
export function markup(
  video: Video,
  clip: string | string[],
  options: Options = {},
) {
  const muted = !options.unmuted;
  // Only generated data belongs in this page. The extension reads these
  // globals through its normal page bridge, in a separate execution world.
  const records = JSON.stringify(videos).replaceAll("<", "\\u003c");
  return `<!doctype html><meta charset="utf-8"><title>Local</title>
 <h1></h1><div class="bpx-player-container">
 <video ${muted ? "muted" : ""} playsinline preload="auto"></video>
 <button id="full" onclick="this.parentNode.requestFullscreen()">Full</button><button id="exit" onclick="document.exitFullscreen()">Exit</button>
 <button id="manual-next" onclick="navigate('multi-p');player().play().catch(()=>{})">Select part</button>
 <button id="play">Play</button><button id="pause">Pause</button>
 <button id="seek">Seek</button><button id="rate">Rate</button>
 </div>
 <script>
 const catalog=${records}, tracks=${JSON.stringify(Array.isArray(clip) ? clip : [clip])}.map(data=>Uint8Array.from(atob(data),c=>c.charCodeAt(0))),bytes=tracks[0];
 const media=URL.createObjectURL(new Blob([bytes],{type:"video/webm"}));
 let release=()=>{holding=false;player().src=media};
 function metadataOnly(el){
   const stream=new MediaSource();
   el.src=URL.createObjectURL(stream);
   stream.addEventListener("sourceopen",()=>{
    // Decode metadata on both tracks and withhold their WebM clusters.
    // Separate buffers avoid non-monotonic interleaving of Opus pre-roll.
    const pending=tracks.map((track,i)=>new Promise(resolve=>{
      const buffer=stream.addSourceBuffer(i?'audio/webm; codecs="opus"':'video/webm; codecs="vp8"');
      const start=track.findIndex((x,j)=>x===31&&track[j+1]===67&&track[j+2]===182&&track[j+3]===117);
      if(start<1)throw Error("Missing WebM cluster");
      buffer.addEventListener("updateend",()=>resolve(()=>buffer.appendBuffer(track.slice(start))),{once:true});
      buffer.appendBuffer(track.slice(0,start));
    }));
    release=()=>Promise.all(pending).then(append=>append.forEach(f=>f()));
   },{once:true});
 }
 let current, next, holding=${Boolean(options.delayMetadata)};
 const player=()=>document.querySelector("video");
 const audit=window.audit={mounts:[],plays:0,playCalls:0,events:[],hold:{}};
 // Count attempted calls even if a fixture play is rejected before a play event.
 const play=HTMLMediaElement.prototype.play;
 HTMLMediaElement.prototype.play=function(){audit.playCalls++;return play.call(this)};
 // Site keyboard semantics. The scenario can only drive this with trusted keys.
 document.addEventListener("keydown",e=>{
   if(!e.isTrusted||e.code!=="ArrowRight")return;
   e.preventDefault();
   const v=player();
   if(!e.repeat)audit.hold={saved:v.playbackRate,repeats:0};
   else if(++audit.hold.repeats===1){v.playbackRate=3;audit.hold.peak=v.playbackRate}
 });
 document.addEventListener("keyup",e=>{
   if(!e.isTrusted||e.code!=="ArrowRight"||!audit.hold.repeats)return;
   player().playbackRate=audit.hold.saved;
   audit.hold.restored=player().playbackRate;
 });
 function mount(el){
  el.muted=${muted};
  audit.mounts.push({muted:el.muted,attribute:el.defaultMuted,activated:navigator.userActivation.hasBeenActive});
  for(const event of ["waiting","stalled","playing","canplay","pause","ended","play","seeking","seeked","ratechange","timeupdate"]) el.addEventListener(event,()=>{
   audit.events.push(event);
   if(event==="play")audit.plays++;
   if(event==="ended" && next){const k=next;next=null;
     // SPA autoplay reuses the player. Replacing it would end the session
     // before the bridge has delivered the previous episode's identity.
     setTimeout(()=>{identity(k);history.pushState({},"",current.url);el.src=media},0)}
  });
  if(${!!options.delayCanplay})metadataOnly(el);
  else if(!holding)el.src=media;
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
 window.onpopstate=()=>{const match=catalog.find(v=>v.url===location.href);if(match){identity(match.kind);replace()}};
 window.fixture={navigate,replace,autoNext:k=>next=k,release:()=>release(),buffer:on=>{for(const name of on?["waiting","stalled"]:["canplay","playing"])player().dispatchEvent(new Event(name))}};
 </script>`;
}

export async function routeSite(
  context: BrowserContext,
  clip: string | string[],
  endpoint: string,
  options: Options = {},
) {
  const allowed = new URL(endpoint.replace(/^ws/, "http")).origin;
  await context.route(/^https?:/, (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin === allowed ||
      (url.hostname === "127.0.0.1" && options.additional?.includes(url.origin))
    )
      return route.continue();
    if (
      url.origin === "https://api.bilibili.com" &&
      url.pathname === "/x/web-interface/nav"
    )
      return route.fulfill({ json: { code: -101, data: { isLogin: false } } });
    const video = routedVideo(url.href, videos);
    if (!video) return route.abort();
    return route.fulfill({
      contentType: "text/html",
      body: markup(video, clip, options),
    });
  });
}

interface Mount {
  muted: boolean;
  attribute: boolean;
  activated: boolean;
}

export function verifyColdStart(
  state: Mount & {
    paused: boolean;
    plays: number;
    playCalls: number;
    mounts: Mount[];
  },
) {
  const cold = (v: Mount) =>
    v.muted === true && v.attribute === true && v.activated === false;
  if (
    !state ||
    !cold(state) ||
    state.paused !== true ||
    state.plays !== 0 ||
    state.playCalls !== 0 ||
    !state.mounts.length ||
    !state.mounts.every(cold)
  )
    throw Error("Unmuted or pre-activated before play");
  return state;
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
            (m: Mount) =>
              m.muted === !options.unmuted &&
              m.attribute === m.muted &&
              (options.revisited || !m.activated),
          )
        )
          throw Error("Invalid media precondition on " + video.kind);
        return options.delayMetadata
          ? state.ready === 0
          : options.delayCanplay
            ? state.ready === 1
            : state.ready >= 3;
      }, "bridge, media and share button on " + video.kind);
    } finally {
      await session.detach();
    }
  }
  async verifyStart() {
    const cdp = await this.page.context().newCDPSession(this.page);
    try {
      const { result } = await cdp.send("Runtime.evaluate", {
        expression: `(()=>{const v=document.querySelector('video');
          return {muted:v.muted,attribute:v.defaultMuted,paused:v.paused,
            activated:navigator.userActivation.hasBeenActive,plays:audit.plays,
            playCalls:audit.playCalls,mounts:audit.mounts}})()`,
        userGesture: false,
        returnByValue: true,
      });
      return verifyColdStart(result.value);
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
        awaitPromise: true,
      });
      if (exceptionDetails) throw Error("Fixture action failed: " + action);
    } finally {
      await cdp.detach();
    }
  }
}
