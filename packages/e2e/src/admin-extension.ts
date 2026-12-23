import { until } from "../../../bench/spike/runtime.mjs";
import { browserClient } from "./browser.js";
import { buildExtension } from "./build.js";
import { link } from "./link.js";
import { prepareAdminServer, type AdminServerOptions } from "./admin-server.js";
import { roomDetail } from "./admin-fixtures.js";
import type { Diagnostics } from "./artifacts.js";
import type { Run } from "./run.js";
import { SEED_ORIGIN, connectSeed, type SeedClient } from "./seed.js";

export type AdminExtensionLab = Awaited<
  ReturnType<typeof createAdminExtensionLab>
>;

/**
 * Admin server plus one real extension member routed through a controllable
 * loopback proxy. Node fixture clients seed rooms and act as the other member.
 */
export async function createAdminExtensionLab(
  run: Run,
  output: Diagnostics,
  metadata: Record<string, unknown>,
  options: AdminServerOptions = {},
) {
  const service = await prepareAdminServer(run, output, {
    role: "admin",
    sessionTtlMs: 3_600_000,
    ...options,
  });
  const build = await buildExtension(run, "chrome", service.bootstrap);
  let memberCount = 0;
  async function launchMember() {
    const member = await browserClient(
      run,
      build,
      service.bootstrap,
      undefined,
      "member",
      output,
    );
    const index = ++memberCount;
    const label = index === 1 ? "member-page" : "member" + index + "-page";
    // Register before any setup or popup can fail, while the profile is live.
    run.defer(async () => {
      if (!member.page.isClosed()) await output.capture(member.page, label);
    });
    return member;
  }
  const client = await launchMember();
  metadata.browser = client.context.browser()?.version();
  metadata.extensionId = client.origin.slice("chrome-extension://".length);
  metadata.extensionOrigin = client.origin;
  metadata.origins = [client.origin, SEED_ORIGIN];
  // A shared video auto-opens in the member tab. Keep that navigation local
  // and harmless so the real popup can still be opened afterwards.
  await client.context.route("https://www.bilibili.com/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><title>Local shared</title><video muted playsinline></video>',
    }),
  );
  await client.context.route("https://api.bilibili.com/**", (route) =>
    route.fulfill({ json: { code: -101, data: { isLogin: false } } }),
  );
  await service.start([client.origin, SEED_ORIGIN]);
  metadata.port = new URL(service.httpUrl).port;
  metadata.adminOrigin = new URL(service.httpUrl).origin;
  const network = await link(run, service.wsUrl, client.origin);
  const setupPopup = await client.open(service.bootstrap);
  await setupPopup.configure(network.url);
  await setupPopup.close();
  const fixtureToken = await service.apiLogin();
  const owners: SeedClient[] = [];
  run.defer(() => {
    for (const owner of owners) owner.close();
  });

  async function joinRoom(options: { ownerName: string; shareTitle?: string }) {
    const owner = await connectSeed(service.wsUrl);
    owners.push(owner);
    const identity = await owner.create(options.ownerName);
    if (options.shareTitle)
      await owner.share(
        identity.memberToken,
        options.shareTitle,
        "BV1govclient",
      );
    const joinPopup = await client.open(network.url);
    await joinPopup.join(identity.roomCode + ":" + identity.joinToken);
    if (options.shareTitle) {
      // Joining an already-shared room opens the video in a new tab and closes
      // the action popup. Observe the seat on the server, then reopen a fresh
      // popup on the original tab when the scenario asks for one.
      await until(async () => {
        const { detail } = await roomDetail(
          service,
          fixtureToken,
          identity.roomCode,
        );
        return detail !== undefined && detail.members.length >= 2;
      }, "extension joined shared room " + identity.roomCode);
      await joinPopup.close().catch(() => undefined);
    } else {
      await until(async () => {
        const view = await joinPopup.view();
        return (
          view.joined &&
          view.connected &&
          view.room === identity.roomCode &&
          view.members.length >= 2
        );
      }, "extension joined room " + identity.roomCode);
      await joinPopup.close();
    }
    return {
      owner,
      identity,
      code: identity.roomCode,
      displayName: options.ownerName,
    };
  }

  async function openPopup() {
    return client.open(network.url);
  }

  async function addClient() {
    const extra = await launchMember();
    const popup = await extra.open(service.bootstrap);
    await popup.configure(network.url);
    await popup.close();
    return extra;
  }

  return {
    service,
    build,
    client,
    network,
    fixtureToken,
    joinRoom,
    openPopup,
    addClient,
  };
}
