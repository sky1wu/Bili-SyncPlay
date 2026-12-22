import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { join } from "node:path";
import { sampleClip } from "../../../bench/spike/clip.mjs";
import { launch } from "../../../bench/spike/browser.mjs";
import { dispose, until } from "../../../bench/spike/runtime.mjs";
import { buildExtension, validateBuild } from "./build.js";
import { prepareServer } from "./server.js";
import { browserClient } from "./browser.js";
import { redisRuntime } from "./redis.js";
import { routeSite, videos, BilibiliPage } from "./site.js";
import { execute, type Scenario } from "./runner.js";
import { Attempt, coverage } from "./evidence.js";
import { catalog } from "./catalog.js";

const { values } = parseArgs({ options: { scenario: { type: "string" } } });

const trace: Scenario = {
  id: "trace",
  sensitive: false,
  async execute(run, output, metadata) {
    const clean: (() => Promise<void>)[] = [];
    run.defer(() => dispose(clean));
    const { context } = await launch(
      join(run.runtime, "trace"),
      null,
      null,
      false,
      clean,
    );
    metadata.browser = context.browser()?.version();
    await output.watch(context, "owner");
    const page = context.pages()[0];
    await page.setContent("<h1>Infrastructure only</h1>");
    await output.capture(page, "owner");
  },
};

const clients: Scenario = {
  id: "clients",
  sensitive: true,
  async execute(run, output, metadata) {
    const server = await prepareServer(run, true, (value) =>
      output.register(value),
    );
    const redis = await output.step("redis", () =>
      redisRuntime(run, process.env.REDIS_URL),
    );
    metadata.redis = redis.mode;
    const chrome = await output.step("chrome-build", () =>
      buildExtension(run, "chrome", server.bootstrap),
    );
    const firefox = await output.step("firefox-build", () =>
      buildExtension(run, "firefox", server.bootstrap),
    );
    await validateBuild(run, firefox, "firefox", server.bootstrap);
    // Wait for both setups even when one fails so late disposers cannot escape cleanup.
    const results = await Promise.allSettled(
      (["owner", "member"] as const).map((role) =>
        output.step(role, () =>
          browserClient(run, chrome, server.bootstrap, server.ca, role, output),
        ),
      ),
    );
    const [owner, member] = results.map((r) => {
      if (r.status === "rejected") throw r.reason;
      return r.value;
    });
    const pair = [owner, member];
    metadata.browser = owner.context.browser()?.version();
    metadata.origins = pair.map((c) => c.origin);
    const service = await server.start(pair.map((c) => c.origin));
    metadata.port = new URL(service.url).port;
    // Verify masking against two different private values before opening real fixtures.
    const maskPage = await owner.context.newPage();
    try {
      await maskPage.setContent("<label>Masked <input data-private></label>");
      await maskPage.locator("input").fill("synthetic-one");
      await output.capture(maskPage, "probe-one");
      await maskPage.locator("input").fill("synthetic-two");
      await output.capture(maskPage, "probe-two");
      output.verifyMask("probe-one", "probe-two");
    } finally {
      await maskPage.close();
    }
    const clip = await sampleClip(run.runtime, 10);
    for (const c of pair) await routeSite(c.context, clip, service.url);
    try {
      // Exercise popup wake before content hydration can become another wake source.
      const popup = await owner.open(server.bootstrap);
      await popup.configure(service.url);
      const attempt = new Attempt({
        runId: run.id,
        scenarioId: clients.id,
        attemptId: String(metadata.attemptId),
      });
      const op = attempt.begin("room.create");
      metadata.operationExecutionId = op.id;
      const inspect = await output.step(
        "room.create",
        async () => {
          await popup.create();
          const code = await popup.code();
          const inspect = await service.inspect(code);
          await op.check("room.create/initiator-visible", () =>
            popup.confirmJoined(),
          );
          await op.check(
            "room.create/server-result",
            async () => (await inspect()).members.length === 1,
          );
          return inspect;
        },
        op.id,
      );
      const original = (await inspect()).members[0];
      metadata.coverage = coverage(
        run.id,
        attempt.executions,
        attempt.evidence,
        catalog.filter((o) => o.operationKey === "room.create"),
      );
      await output.json("evidence", {
        executions: attempt.executions,
        evidence: attempt.evidence,
      });
      metadata.operationExecutionId = null;
      await popup.close();
      assert.deepEqual(service.trace, [
        "/api/connection-check",
        "/",
        "upgrade",
      ]);
      await server.closeBootstrapSink();
      await server.closeBootstrapSink();
      assert.equal(server.unexpectedRequests, 0);
      metadata.wake = await owner.restart(service.url);
      await until(async () => {
        const { members } = await inspect();
        return (
          members.length === 1 &&
          members[0].memberId === original.memberId &&
          members[0].sessionId !== original.sessionId
        );
      }, "room restored with the original member");
      const memberPopup = await member.open(server.bootstrap);
      await memberPopup.close();
      const player = new BilibiliPage(owner.page);
      for (const video of videos)
        await output.step(video.kind, () => player.open(video));
      await new BilibiliPage(member.page).open(videos[0]);
      await player.fixture("replace");
      await player.ready(videos.at(-1)!);
      await player.fixture("navigate", "video");
      await player.ready(videos[0]);
      await validateBuild(run, chrome, "chrome", server.bootstrap);
      await output.json("catalog", catalog);
    } finally {
      await output.json("server", server.events);
      const playback = await Promise.all(
        pair.map((c) =>
          c.page.evaluate(() => {
            const el = document.querySelector("video");
            return {
              url: location.origin + location.pathname,
              time: el?.currentTime,
              paused: el?.paused,
              ready: el?.readyState,
              rate: el?.playbackRate,
              at: performance.now(),
            };
          }),
        ),
      );
      await output.json("playback", playback);
      await output.capture(owner.page, "owner");
      await output.capture(member.page, "member");
    }
  },
};
await execute([trace, clients], values.scenario);
