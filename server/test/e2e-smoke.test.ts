/**
 * E2E smoke test — single-node, in-memory, no external dependencies.
 *
 * Covers the primary sync flow end-to-end:
 *   create room → join → share video → playback update → member leave
 *
 * All four protocol hops (owner→server, server→joiner broadcasts) are verified
 * at the WebSocket message level, making this the minimum viable regression
 * guard for the popup → background → server → content sync chain.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocket, type RawData } from "ws";
import {
  isRoomPlaybackPayload,
  isRoomStatePayload,
  PROTOCOL_VERSION,
} from "@bili-syncplay/protocol";
import { CURRENT_PROTOCOL_VERSION } from "../src/messages.js";
import {
  createSyncServer,
  getDefaultPersistenceConfig,
  getDefaultSecurityConfig,
} from "../src/app.js";

const ALLOWED_ORIGIN = "chrome-extension://allowed-extension";

async function startSmokeServer() {
  const server = await createSyncServer(
    {
      ...getDefaultSecurityConfig(),
      allowedOrigins: [ALLOWED_ORIGIN],
    },
    getDefaultPersistenceConfig(),
    {
      logEvent: () => {},
      serviceVersion: "0.0.0-e2e-smoke",
      adminUiConfig: { enabled: false },
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.httpServer.listen(0, "127.0.0.1", () => resolve());
    server.httpServer.once("error", reject);
  });

  const address = server.httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to resolve test server address.");
  }

  return {
    wsUrl: `ws://127.0.0.1:${address.port}`,
    close: () => server.close(),
  };
}

async function connect(wsUrl: string): Promise<WebSocket> {
  const socket = new WebSocket(wsUrl, { origin: ALLOWED_ORIGIN });
  await once(socket, "open");
  return socket;
}

function collector(socket: WebSocket) {
  const queue: Array<Record<string, unknown>> = [];
  socket.on("message", (raw: RawData) => {
    queue.push(JSON.parse(raw.toString()) as Record<string, unknown>);
  });

  return {
    async next(type: string, timeoutMs = 3_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const i = queue.findIndex((m) => m.type === type);
        if (i >= 0) return queue.splice(i, 1)[0];
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for "${type}". Queue: ${JSON.stringify(queue.map((m) => m.type))}`,
      );
    },
    async absent(type: string, windowMs = 200) {
      const deadline = Date.now() + windowMs;
      while (Date.now() < deadline) {
        if (queue.some((m) => m.type === type)) {
          throw new Error(`Unexpected message "${type}" appeared in queue`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

async function closeSocket(socket: WebSocket) {
  if (
    socket.readyState === WebSocket.CLOSING ||
    socket.readyState === WebSocket.CLOSED
  )
    return;
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 300);
    socket.once("close", () => {
      clearTimeout(t);
      resolve();
    });
    socket.close();
  });
}

function checkRelayTime(message: Record<string, unknown>, version: number) {
  if (message.type === "room:playback-updated") {
    assert.ok(isRoomPlaybackPayload(message.payload));
    assert.ok(!("members" in message.payload));
  } else {
    assert.ok(isRoomStatePayload(message.payload));
    assert.equal("roomVersion" in message.payload, version >= 7);
  }
  assert.equal("relayElapsedMs" in message.payload, version >= 6);
}

for (const [ownerVersion, joinerVersion] of [
  [PROTOCOL_VERSION, PROTOCOL_VERSION],
  [7, PROTOCOL_VERSION],
  [PROTOCOL_VERSION, 7],
  [6, PROTOCOL_VERSION],
  [5, PROTOCOL_VERSION],
  [PROTOCOL_VERSION, 5],
]) {
  test(`e2e smoke: create room → join → share video → playback update → member leave (v${ownerVersion}/v${joinerVersion})`, () =>
    runSmoke(ownerVersion, joinerVersion));
}

async function runSmoke(ownerVersion: number, joinerVersion: number) {
  assert.equal(PROTOCOL_VERSION, CURRENT_PROTOCOL_VERSION);
  const srv = await startSmokeServer();
  const ownerSocket = await connect(srv.wsUrl);
  const joinerSocket = await connect(srv.wsUrl);
  const ownerMsg = collector(ownerSocket);
  const joinerMsg = collector(joinerSocket);

  try {
    // ── 1. Owner creates a room ─────────────────────────────────────────────
    ownerSocket.send(
      JSON.stringify({
        type: "room:create",
        payload: { displayName: "Alice", protocolVersion: ownerVersion },
      }),
    );

    const created = await ownerMsg.next("room:created");
    const createdPayload = created.payload as {
      roomCode: string;
      joinToken: string;
      memberToken: string;
      memberId: string;
    };
    assert.ok(createdPayload.roomCode, "room:created must include roomCode");
    assert.ok(createdPayload.joinToken, "room:created must include joinToken");
    assert.ok(
      createdPayload.memberToken,
      "room:created must include memberToken",
    );
    await ownerMsg.next("room:state");

    // ── 2. Joiner joins the room ────────────────────────────────────────────
    joinerSocket.send(
      JSON.stringify({
        type: "room:join",
        payload: {
          roomCode: createdPayload.roomCode,
          joinToken: createdPayload.joinToken,
          displayName: "Bob",
          protocolVersion: joinerVersion,
        },
      }),
    );

    const joined = await joinerMsg.next("room:joined");
    const joinedPayload = joined.payload as { memberToken: string };
    assert.ok(
      joinedPayload.memberToken,
      "room:joined must include memberToken",
    );

    const joinerStateAfterJoin = await joinerMsg.next("room:state");
    assert.equal(
      (joinerStateAfterJoin.payload as { members: unknown[] }).members.length,
      2,
      "joiner's room:state must list 2 members",
    );

    const ownerStateAfterJoin = await ownerMsg.next("room:member-joined");
    assert.equal(
      (ownerStateAfterJoin.payload as { member: { name: string } }).member.name,
      "Bob",
      "owner must be notified of second member",
    );

    // ── 3. Owner shares a video ─────────────────────────────────────────────
    const videoUrl = "https://www.bilibili.com/video/BV1xx411c7mD?p=1";
    ownerSocket.send(
      JSON.stringify({
        type: "video:share",
        payload: {
          memberToken: createdPayload.memberToken,
          shareRequestId: 42,
          video: {
            videoId: "BV1xx411c7mD",
            url: videoUrl,
            title: "Test Episode",
          },
          playback: {
            url: videoUrl,
            currentTime: 0,
            playState: "paused",
            playbackRate: 1,
            updatedAt: Date.now(),
            serverTime: 0,
            actorId: createdPayload.memberId,
            seq: 1,
          },
        },
      }),
    );

    const ownerSharedState = await ownerMsg.next("room:state");
    if (ownerVersion >= 8) {
      assert.deepEqual((await ownerMsg.next("video:share-result")).payload, {
        shareRequestId: 42,
        accepted: true,
      });
    } else {
      await ownerMsg.absent("video:share-result");
    }
    await joinerMsg.absent("video:share-result");
    checkRelayTime(ownerSharedState, ownerVersion);
    assert.equal(
      (ownerSharedState.payload as { sharedVideo?: { title?: string } })
        .sharedVideo?.title,
      "Test Episode",
      "owner must see shared video title",
    );

    const joinerSharedState = await joinerMsg.next("room:state");
    checkRelayTime(joinerSharedState, joinerVersion);
    assert.equal(
      (joinerSharedState.payload as { sharedVideo?: { title?: string } })
        .sharedVideo?.title,
      "Test Episode",
      "joiner must receive shared video broadcast",
    );
    assert.equal(
      (
        joinerSharedState.payload as {
          playback?: { actorId?: string };
        }
      ).playback?.actorId,
      createdPayload.memberId,
      "initial playback actorId must match the sharing member",
    );

    // ── 4. Owner sends a playback update ───────────────────────────────────
    ownerSocket.send(
      JSON.stringify({
        type: "playback:update",
        payload: {
          memberToken: createdPayload.memberToken,
          playback: {
            url: videoUrl,
            currentTime: 137,
            playState: "playing",
            playbackRate: 1,
            updatedAt: Date.now(),
            serverTime: 0,
            actorId: createdPayload.memberId,
            seq: 2,
          },
        },
      }),
    );

    const playbackType = (version: number) =>
      version >= 7 ? "room:playback-updated" : "room:state";
    checkRelayTime(
      await ownerMsg.next(playbackType(ownerVersion)),
      ownerVersion,
    );
    const joinerPlaybackState = await joinerMsg.next(
      playbackType(joinerVersion),
    );
    checkRelayTime(joinerPlaybackState, joinerVersion);
    assert.equal(
      (
        joinerPlaybackState.payload as {
          playback?: { currentTime?: number; playState?: string };
        }
      ).playback?.currentTime,
      137,
      "joiner must receive updated currentTime",
    );
    assert.equal(
      (
        joinerPlaybackState.payload as {
          playback?: { playState?: string };
        }
      ).playback?.playState,
      "playing",
      "joiner must receive updated playState",
    );

    joinerSocket.send(
      JSON.stringify({
        type: "sync:request",
        payload: { memberToken: joinedPayload.memberToken },
      }),
    );
    checkRelayTime(await joinerMsg.next("room:state"), joinerVersion);

    // ── 5. Joiner leaves the room ───────────────────────────────────────────
    joinerSocket.send(
      JSON.stringify({
        type: "room:leave",
        payload: { memberToken: joinedPayload.memberToken },
      }),
    );

    const ownerStateAfterLeave = await ownerMsg.next("room:member-left");
    assert.equal(
      (ownerStateAfterLeave.payload as { member: { name: string } }).member
        .name,
      "Bob",
      "owner must see member count drop to 1 after joiner leaves",
    );

    // No stray room:state messages after leave settles
    await ownerMsg.absent("room:state");
    await joinerMsg.absent("room:state");
  } finally {
    await closeSocket(ownerSocket);
    await closeSocket(joinerSocket);
    await srv.close();
  }
}

test("share receipts identify committed writes, duplicates and rejections on the requesting socket only", async () => {
  const srv = await startSmokeServer();
  const socket = await connect(srv.wsUrl);
  const messages = collector(socket);
  try {
    socket.send(
      JSON.stringify({ type: "room:create", payload: { protocolVersion: 8 } }),
    );
    const created = await messages.next("room:created");
    const { memberToken } = created.payload as { memberToken: string };
    await messages.next("room:state");
    const share = (shareRequestId: number, token = memberToken) =>
      socket.send(
        JSON.stringify({
          type: "video:share",
          payload: {
            memberToken: token,
            shareRequestId,
            video: {
              videoId: "BV1xx411c7mD",
              url: "https://www.bilibili.com/video/BV1xx411c7mD",
              title: "Video",
            },
          },
        }),
      );
    share(1);
    share(2);
    share(3, "invalid-member-token");
    share(4);
    for (const id of [1, 2]) {
      assert.deepEqual((await messages.next("video:share-result")).payload, {
        shareRequestId: id,
        accepted: id === 1,
      });
    }
    for (const [shareRequestId, code] of [
      [3, "member_token_invalid"],
      [4, "rate_limited"],
    ]) {
      assert.partialDeepStrictEqual((await messages.next("error")).payload, {
        shareRequestId,
        code,
      });
    }
    await messages.absent("video:share-result");
  } finally {
    await closeSocket(socket);
    await srv.close();
  }
});
