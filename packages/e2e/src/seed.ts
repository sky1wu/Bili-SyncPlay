import { once } from "node:events";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION } from "@bili-syncplay/protocol";
import { until } from "../../../bench/spike/runtime.mjs";

/** Synthetic Chromium-extension origin used only by Node fixture clients. */
export const SEED_ORIGIN = "chrome-extension://" + "a".repeat(32);

export type SeedIdentity = {
  roomCode: string;
  memberId: string;
  joinToken: string;
  memberToken: string;
};

export type SeedClient = Awaited<ReturnType<typeof connectSeed>>;

export async function connectSeed(
  url: string,
  origin = SEED_ORIGIN,
): Promise<{
  messages: Array<{ type: string; payload?: Record<string, unknown> }>;
  send(message: unknown): void;
  create(displayName: string): Promise<SeedIdentity>;
  join(
    roomCode: string,
    joinToken: string,
    displayName: string,
    memberToken?: string,
  ): Promise<SeedIdentity>;
  share(memberToken: string, title: string, videoId: string): Promise<void>;
  playback(
    identity: SeedIdentity,
    url: string,
    currentTime: number,
    seq: number,
  ): Promise<void>;
  leave(memberToken: string): void;
  close(): void;
}> {
  const socket = new WebSocket(url, { origin, handshakeTimeout: 5000 });
  await once(socket, "open");
  const messages: Array<{ type: string; payload?: Record<string, unknown> }> =
    [];
  socket.on("message", (data) => {
    try {
      const parsed = JSON.parse(String(data)) as {
        type: string;
        payload?: Record<string, unknown>;
      };
      if (typeof parsed.type === "string") messages.push(parsed);
    } catch {
      // Fixture transport only; malformed frames fail the awaited predicate.
    }
  });
  socket.on("error", () => undefined);
  const send = (message: unknown) => socket.send(JSON.stringify(message));
  async function waitFor(type: string, timeout = 5000) {
    return until(
      () => {
        const error = messages.find((message) => message.type === "error");
        if (error)
          throw Error(
            "seed " +
              type +
              " failed: " +
              error.payload?.code +
              " " +
              error.payload?.message,
          );
        return messages.find((message) => message.type === type);
      },
      "seed " + type,
      timeout,
    );
  }
  return {
    messages,
    send,
    async create(displayName) {
      send({
        type: "room:create",
        payload: { displayName, protocolVersion: PROTOCOL_VERSION },
      });
      const message = await waitFor("room:created");
      const payload = message.payload!;
      return {
        roomCode: String(payload.roomCode),
        memberId: String(payload.memberId),
        joinToken: String(payload.joinToken),
        memberToken: String(payload.memberToken),
      };
    },
    async join(roomCode, joinToken, displayName, memberToken) {
      const before = messages.length;
      send({
        type: "room:join",
        payload: {
          roomCode,
          joinToken,
          displayName,
          protocolVersion: PROTOCOL_VERSION,
          ...(memberToken ? { memberToken } : {}),
        },
      });
      const message = await until(
        () => {
          const error = messages
            .slice(before)
            .find((entry) => entry.type === "error");
          if (error)
            throw Error(
              "seed room:joined failed: " +
                error.payload?.code +
                " " +
                error.payload?.message,
            );
          return messages
            .slice(before)
            .find((entry) => entry.type === "room:joined");
        },
        "seed room:joined",
        5000,
      );
      const payload = message.payload!;
      return {
        roomCode: String(payload.roomCode),
        memberId: String(payload.memberId),
        joinToken,
        memberToken: String(payload.memberToken),
      };
    },
    async share(memberToken, title, videoId) {
      const before = messages.length;
      send({
        type: "video:share",
        payload: {
          memberToken,
          video: {
            videoId,
            title,
            url: "https://www.bilibili.com/video/" + videoId,
          },
        },
      });
      await until(
        () =>
          messages
            .slice(before)
            .some(
              (message) =>
                message.type === "room:state" &&
                (message.payload?.sharedVideo as { title?: string } | null)
                  ?.title === title,
            ),
        "seed shared state",
        5000,
      );
    },
    async playback({ memberToken, memberId }, url, currentTime, seq) {
      send({
        type: "playback:update",
        payload: {
          memberToken,
          playback: {
            url,
            currentTime,
            playState: "paused",
            playbackRate: 1,
            updatedAt: Date.now(),
            serverTime: Date.now(),
            actorId: memberId,
            seq,
          },
        },
      });
    },
    leave(memberToken) {
      send({ type: "room:leave", payload: { memberToken } });
    },
    close() {
      socket.close();
    },
  };
}
