import { until } from "../../../bench/spike/runtime.mjs";
import { sampleClip } from "../../../bench/spike/clip.mjs";
import { prepareServer } from "./server.js";
import { buildExtension } from "./build.js";
import { launchPair } from "./pair.js";
import { operations } from "./operations.js";
import { catalog } from "./catalog.js";
import { routeSite, BilibiliPage, videos, type Video } from "./site.js";
import type { Scenario } from "./runner.js";

type Client = Awaited<ReturnType<typeof launchPair>>["owner"];
export type PageSession = Awaited<ReturnType<typeof setup>>;
export async function setup(
  ...[run, output, metadata]: Parameters<Scenario["execute"]>
) {
  const server = await prepareServer(run, true, (v) => output.register(v));
  const build = await buildExtension(run, "chrome", server.bootstrap);
  const { owner, member, pair, service } = await launchPair(
    run,
    output,
    metadata,
    server,
    build,
  );
  const kind = metadata.scenarioId;
  const clip = await sampleClip(run.runtime, kind === "auto-next" ? 12 : 30);
  for (const client of pair)
    await routeSite(
      client.context,
      kind === "canplay" && client === member
        ? await sampleClip(run.runtime, 30, true)
        : clip,
      service.url,
      {
        delayMetadata: kind === "metadata" && client === member,
        delayCanplay: kind === "canplay" && client === member,
        additional: [service.wsUrl, server.bootstrap].map(
          (u) => new URL(u.replace("ws:", "http:")).origin,
        ),
      },
    );
  const player = new BilibiliPage(owner.page);
  const peer = () => new BilibiliPage(member.page);
  const ops = operations(run, output, metadata, String(metadata.scenarioId));
  const { operation } = ops;
  const visible = async (key: string, action: () => Promise<boolean>) =>
    operation(key, async (check) => check("initiator-visible", await action()));
  const configure = async (c: Client) => {
    const p = await c.open(server.bootstrap);
    await p.configure(service.url);
    await p.close();
    return c.open(service.url);
  };
  async function room(video: Video = videos[0]) {
    await player.open(video);
    const a = await configure(owner);
    await a.create();
    const inspect = await service.inspect(await a.code());
    await owner.context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const invite = await a.copyInvite();
    output.register(invite);
    output.register(invite.split(":")[1]);
    await a.close();
    const b = await configure(member);
    await b.join(invite);
    await until(async () => (await b.view()).members.length === 2, "join");
    await b.close();
    return inspect;
  }
  return {
    output,
    metadata,
    ops,
    visible,
    server,
    owner,
    member,
    player,
    peer,
    service,
    room,
    configure,
  };
}

export function scenario(
  id: string,
  requirements: string[],
  work: (s: PageSession) => Promise<void>,
): Scenario {
  return {
    id,
    sensitive: true,
    async execute(...args) {
      const s = await setup(...args);
      try {
        await work(s);
        s.ops.finish(
          requirements.flatMap((id) =>
            id.startsWith("REQ-")
              ? catalog
                  .filter((c) => c.requirementId === id)
                  .map((c) => c.operationKey)
              : [id],
          ),
        );
      } finally {
        await s.ops.save();
        await s.output.json("server", s.server.events);
        const samples = await Promise.all(
          [s.owner, s.member].map(async (client) => {
            if (client.page.isClosed()) return { closed: true };
            return client.page.evaluate(() => {
              const v = document.querySelector("video");
              return {
                path: location.pathname,
                at: performance.now(),
                currentTime: v?.currentTime,
                paused: v?.paused,
                readyState: v?.readyState,
                playbackRate: v?.playbackRate,
              };
            });
          }),
        );
        await s.output.json("playback", samples);
        await s.output.capture(s.owner.page, "owner");
        await s.output.capture(s.member.page, "member");
      }
    },
  };
}
