# Protocol Reference

[English](./protocol.md) | [简体中文](./protocol.zh-CN.md)

`@bili-syncplay/protocol` (`packages/protocol/`) is the single source of truth for the wire protocol between the extension and the server: message types, domain types, type guards, and Bilibili URL normalization. Always import through the package root; internal file layout is not part of the public surface. For the change process (versioning, compatibility windows, test checklist), see [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Versioning

| Constant                   | Location                                | Value | Meaning                                                      |
| -------------------------- | --------------------------------------- | ----- | ------------------------------------------------------------ |
| `PROTOCOL_VERSION`         | `packages/protocol/src/types/common.ts` | `8`   | Version sent by the extension in `room:create` / `room:join` |
| `CURRENT_PROTOCOL_VERSION` | `server/src/messages.ts`                | `8`   | Version the server currently speaks                          |
| `MIN_PROTOCOL_VERSION`     | `server/src/messages.ts`                | `1`   | Oldest client version the server still accepts               |

Clients send `protocolVersion` inside the `room:create` / `room:join` payload; the server rejects clients below `MIN_PROTOCOL_VERSION` with the `unsupported_protocol_version` error code. Legacy clients that omit `protocolVersion` are treated according to the server's compatibility policy in `server/src/messages.ts`.

## Domain Types

### `SharedVideo`

| Field                 | Type      | Notes                                                                                                                                                                         |
| --------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `videoId`             | `string`  | Normalized video identity                                                                                                                                                     |
| `url`                 | `string`  | Share URL as sent by the sharer — accepted by the normalization helpers but not guaranteed pre-normalized (festival shares keep the raw page URL); normalize before comparing |
| `title`               | `string`  | Display title                                                                                                                                                                 |
| `sharedByMemberId`    | `string?` | Member who currently owns the share. In `room:state` this is resolved against the live member list, so it names the original sharer only while they are present — see below   |
| `sharedByDisplayName` | `string?` | Display name of that member; moves with `sharedByMemberId`                                                                                                                    |

A member id only exists while that member holds a seat, so the id stored at
`video:share` goes stale as soon as the sharer leaves or their `memberToken`
expires. Every `room:state` therefore resolves it: if the stored member is
online it is returned unchanged, otherwise the longest-tenured online member
inherits the share (ties broken by member id). The stored value is never
rewritten, so a sharer who merely dropped off gets the share back on reconnect.

Clients are told the answer and must not derive their own. A membership change
that moves ownership is always followed by a full `room:state`, because
`room:member-joined` / `room:member-left` only edit the recipient's member list
and leave its cached `sharedVideo` untouched.

### `PlaybackState`

| Field           | Type                                        | Notes                                                                                                                                                                                   |
| --------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`           | `string`                                    | URL the state applies to; like `SharedVideo.url`, normalize before comparing                                                                                                            |
| `currentTime`   | `number`                                    | Playback position in seconds                                                                                                                                                            |
| `playState`     | `"playing" \| "paused" \| "buffering"`      | `PlaybackPlayState`                                                                                                                                                                     |
| `syncIntent`    | `"explicit-seek" \| "explicit-ratechange"?` | Marks a state produced by an explicit seek / rate change (`PlaybackSyncIntent`)                                                                                                         |
| `userInitiated` | `boolean?`                                  | Hint that the transition came from an explicit user gesture rather than a buffer stall or remote-state application; receivers may skip flicker-defence debounces. Optional and additive |
| `naturalEnd`    | `boolean?`                                  | Hint that this paused state came from the shared video reaching its natural end; receivers apply it but suppress the misleading "paused" toast. Optional and additive                   |
| `playbackRate`  | `number`                                    | Playback rate                                                                                                                                                                           |
| `updatedAt`     | `number`                                    | Sender timestamp (ms)                                                                                                                                                                   |
| `serverTime`    | `number`                                    | Server timestamp stamped on relay (ms)                                                                                                                                                  |
| `actorId`       | `string`                                    | Member who produced the state                                                                                                                                                           |
| `seq`           | `number`                                    | Monotonic sequence number for ordering                                                                                                                                                  |

The extension and server share `isPlaybackControl` to recognize an explicit seek, an explicit rate change, or a user-initiated pause without `naturalEnd`. Only the two explicit intents can bypass the room's follow check. The extension coalesces periodic progress locally. The server independently checks the previous snapshot, rate and elapsed time before treating a frame as ordinary progress. These classifications add no wire fields.

### `RoomState` and `RoomMember`

- `RoomMember`: `{ id: string; name: string }`
- `RoomState`: `{ roomCode: RoomCode; sharedVideo: SharedVideo | null; playback: PlaybackState | null; members: RoomMember[] }`

## Client Messages (`ClientMessage`)

| Type              | Payload                                                                                  | Auth          | Purpose                                        |
| ----------------- | ---------------------------------------------------------------------------------------- | ------------- | ---------------------------------------------- |
| `room:create`     | `{ displayName?, protocolVersion? }?`                                                    | —             | Create a room                                  |
| `room:join`       | `{ roomCode, joinToken, memberToken?, displayName?, protocolVersion? }`                  | `joinToken`   | Join (or rejoin with a previous `memberToken`) |
| `profile:update`  | `{ memberToken, displayName }`                                                           | `memberToken` | Change display name                            |
| `room:leave`      | `{ memberToken? }?`                                                                      | `memberToken` | Leave the current room                         |
| `video:share`     | `{ memberToken, video: SharedVideo, playback?: PlaybackState, shareRequestId?: number }` | `memberToken` | Share / replace the room's shared video        |
| `playback:update` | `{ memberToken, playback: PlaybackState }`                                               | `memberToken` | Broadcast a playback state change              |
| `sync:request`    | `{ memberToken }`                                                                        | `memberToken` | Request the current room state                 |
| `sync:ping`       | `{ clientSendTime }`                                                                     | —             | Clock-offset probe                             |

## Server Messages (`ServerMessage`)

| Type                    | Payload                                                                  | Purpose                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `room:created`          | `{ roomCode, memberId, joinToken, memberToken, serverProtocolVersion? }` | Room created; carries the invite and session tokens                                                                                     |
| `room:joined`           | `{ roomCode, memberId, memberToken, serverProtocolVersion? }`            | Join succeeded; returns the session `memberToken` (a rejoin with a still-valid previous token reuses it, otherwise a new one is issued) |
| `room:state`            | `RoomState & { roomVersion?, playbackAgeMs?, relayElapsedMs? }`          | Full snapshot on join, sync, share, profile or ownership changes and legacy fallback                                                    |
| `room:playback-updated` | `{ roomCode, roomVersion, playback, playbackAgeMs?, relayElapsedMs? }`   | Playback update for v7+                                                                                                                 |
| `room:member-joined`    | `{ roomCode, member: RoomMember }`                                       | Member joined (delta, sent to `protocolVersion >= 2` clients)                                                                           |
| `room:member-left`      | `{ roomCode, member: RoomMember }`                                       | Member left (delta, sent to `protocolVersion >= 2` clients)                                                                             |
| `video:share-result`    | `{ shareRequestId, accepted }`                                           | Share receipt for the requester only (v8+)                                                                                              |
| `error`                 | `{ code: ErrorCode, message, shareRequestId?: number }`                  | Request failed                                                                                                                          |
| `sync:pong`             | `{ clientSendTime, serverReceiveTime, serverSendTime }`                  | Clock-offset probe response                                                                                                             |
| `server:announcement`   | `{ announcement: Announcement \| null }`                                 | The operator announcement currently in effect, or `null` for none (sent to `protocolVersion >= 5` clients)                              |

### Share receipts (v8)

Roll out servers first, then the extension. When both peers support v8, a manual share includes a positive safe integer `shareRequestId` unique on the socket. It only correlates replies and never enters deduplication or room state. The server returns `video:share-result` to the requesting socket alone. A committed write yields `accepted: true`, a deduplicated request yields `false`, and rejections such as rate limiting echo the ID in `error`. A receipt confirms the write without guaranteeing delivery to other members.

The extension waits up to 10 seconds from tab lookup. Queueing, sending and matching room URLs cannot confirm a request. Expiry drops unsent work. Sent writes may still commit. Replacement and room teardown invalidate old replies. With a v1–v7 or unversioned peer the existing share flow continues and the page only reports dispatch.

### Membership deltas

Membership changes are version-gated (`MEMBER_DELTA_PROTOCOL_VERSION = 2` in `server/src/room-event-consumer.ts`): clients with `protocolVersion >= 2` receive `room:member-joined` / `room:member-left` deltas and must apply them to their member list — `room:state` is not re-broadcast for membership changes. Legacy clients (v1 or no version) receive a full `room:state` instead.

### Playback deltas (v7)

Accepted playback updates attach an optional snapshot to the existing `room_state_updated` bus event. Older nodes ignore the snapshot. New nodes reload full state for events without it. Roll out servers first, then the extension. New nodes forward snapshots directly to v7+ connections in the same room instance. Local v1–v6 or unversioned recipients share one full lookup per event per node. Bootstrap, `sync:request`, shares, profile changes and ownership resyncs still deliver full state.

`roomVersion` is the persisted nonnegative integer revision within a room lifetime. Ignore older revisions and duplicate deltas. Equal-revision full states can update membership and ownership. Replace only playback after bootstrap in the current room with a matching normalized video URL. Request `sync:request` for missing or pending baselines, URL mismatches, revision gaps or superseded full reads. Continuing deltas also trigger a refresh 60 seconds after the last full state to repair missed roster changes. Both delivery durations share the same socket timeline across full and incremental frames. Compute them at send time and strip them before storage.

### Room state refreshes

The extension spaces `sync:request` sends at least three seconds apart per WebSocket. Tabs get the cached state immediately. Tab initialization, recovery after a failed share and playback repairs share one deferred read. A full state can resolve a repair when it covers the highest observed revision. Legacy servers without revisions still work. If another tab requested a read after the last send, the extension keeps one follow-up even when a reply arrives. The reply may predate a missed push. Full states carry no request ID, so a single reply to overlapping reads leaves the other read eligible for one retry.

After joining or creating a room, the extension requests the missing bootstrap snapshot after three seconds. A refresh with no usable reply in three seconds gets one retry, even after a final pause. Idle rooms do not poll. If a pending local share caused the extension to ignore a snapshot, it requests fresh state when the share settles unless an accepted snapshot has already caught up. A room or connection change discards pending work. Only a new connection resets the send interval.

### Playback snapshot age

`room:state` carries an optional `playbackAgeMs` alongside the room state: how long ago the server stamped `playback.serverTime`, computed from the server's own two timestamps at the moment of sending. It lets a client joining a room mid-playback start from where the room actually is instead of from the last broadcast's position, which can be up to one broadcast interval (~2.1s) old.

Two rules keep it sound, neither of which the type system enforces:

- **Computed at every send, never stored.** An age is only true at the instant it is sent; a stored one is a timestamp in disguise. That is why it lives on the `room:state` payload (`RoomStatePayload`) rather than inside `PlaybackState`, which the server persists and clients send back in `playback:update`.
- **A duration, never a timestamp.** A duration is safe across two disagreeing clocks — the receiver only adds it to an anchor of its own. A timestamp would force the receiver to subtract a server time from a local one, which measures the clock disagreement rather than elapsed time (see the [playback timing invariants](./invariants.md#playback-timing-invariants)).

Receivers subtract it from the message's local arrival time to get the anchor the position is extrapolated from (`extension/src/background/clock-sync.ts`), ignoring values that are absent (legacy server), negative, or implausibly large. Absent means "assume current", the pre-#212 behaviour.

### Relay timing (v6)

Only connections advertising `protocolVersion >= 6` receive `relayElapsedMs`. It counts monotonic milliseconds since the first full or incremental playback snapshot sent on this socket, starting at zero. Within one socket and room the receiver subtracts each snapshot’s age before differencing the readings. It compares that interval with media progression and local arrival spacing. Server wall-clock adjustments leave the monotonic interval intact. Both delivery fields are stripped before storage.

This additive change keeps the minimum version at 1. Deploy the server first when possible. New extensions on older servers fall back to differences between consecutive `serverTime` values, which can be unreliable when the wall clock steps as network delay changes. Older extensions still receive the previous format.

### Announcements

`server:announcement` (protocol version 5, #325) carries an operator notice such as "maintenance tonight at 04:30, about 5 minutes":

```ts
type Announcement = {
  id: string; // per publication, [A-Za-z0-9_-]{1,64}; receivers remember dismissals by it
  level: "info" | "warning";
  message: string; // non-blank, at most 500 characters
  scheduledAt?: number; // epoch ms of the announced event, display only
  expiresInMs: number; // > 0: remaining lifetime at the moment of sending
};
```

- **State, not an event.** The payload is the announcement in effect _now_; `null` means there is none (withdrawn or expired). Sending it twice is harmless, so the server needs no delivery trail: it sends the current state to every capable session right after `room:created` / `room:joined` — the first point at which the client's protocol version is known — and broadcasts it whenever it changes.
- **Delivery.** Operators publish and withdraw through the admin API (`/api/admin/announcement`). Each node re-reads the stored announcement every 15 seconds (`server/src/announcement-broadcaster.ts`) and broadcasts on a change of `id`, so a publication or withdrawal reaches clients within one interval, and a node that missed a change (restart, Redis blip) repairs it on its next read. A failed read keeps the last known announcement rather than withdrawing it.
- **Lifetime as a duration.** `expiresInMs`, like `playbackAgeMs`, is safe across disagreeing clocks; the store keeps it as a Redis TTL and reports it with `PTTL`, so no process compares a stored timestamp with its own clock. `scheduledAt` is for a person to read and is never compared with a local clock.
- **Version gate.** Only sessions that sent `protocolVersion >= 5` (`ANNOUNCEMENT_PROTOCOL_VERSION`) receive it. Older clients would drop the unknown type anyway; the gate keeps it off their logs.
- **How the extension shows it** (`extension/src/background/announcement-controller.ts`). The background keeps the latest payload and derives on every read whether to show it: in a room, on the server that sent it, not past `expiresInMs` measured on a local monotonic clock, and not dismissed. A shown announcement appears as a banner at the top of the popup and a `!` on the toolbar icon (blue for `info`, orange for `warning`); a `warning` also appears as a bar at the top of Bilibili pages, fullscreen included, until dismissed. Dismissing it anywhere hides it everywhere; the last 20 dismissed ids are kept in `chrome.storage.local`, so a new publication (a new `id`) shows again.

### Clock synchronization

`sync:ping` / `sync:pong` implement an NTP-style exchange: the client compares `clientSendTime`, `serverReceiveTime`, `serverSendTime`, and its own receive time to estimate the clock offset, which the extension's `clock-controller.ts` maintains. As of #210 that offset is a diagnostic shown in the popup, not an input to playback: positions are extrapolated from a local monotonic anchor instead, and `PlaybackState.serverTime` provides a version tag and a fallback interval when relay timing is unavailable.

## Error Codes (`ErrorCode`)

`origin_not_allowed`, `room_not_found`, `join_token_invalid`, `member_token_invalid`, `not_in_room`, `rate_limited`, `invalid_message`, `payload_too_large`, `room_full`, `unsupported_protocol_version`, `internal_error`

A request that finds an expired room whose guarded collection has not confirmed
whether the room was deleted or revived receives `internal_error`, like every
other bounded store command that cannot answer. That state is deliberately NOT
its own code: it would cost a protocol version and a compatibility gate for
every older client, for a window the next attempt resolves by itself. It must
never be reported as `room_not_found` — the released controller treats that as
terminal for both a pending join and a stored room context, so an outcome that
cannot prove the room absent would clear the user's session on its way past.

The developer-facing symptoms for the common codes are listed in the [troubleshooting section](../development.md#troubleshooting).

## URL Normalization

`parseBilibiliVideoRef(url)` parses a supported Bilibili page URL into `{ videoId, normalizedUrl }`; `normalizeBilibiliUrl(url)` returns just the normalized URL (or `null`). Only `www.bilibili.com` is accepted, with these path shapes:

- `/video/<id>` (multi-part via `?p=`)
- `/bangumi/play/<id>`
- `/festival/<id>` (identity from `bvid` + `cid` query parameters)
- list playback routes `/list/<segment>` and `/medialist/play/<segment>`, where `<segment>` is `watchlater`, a favourites folder `ml<mlid>`, or a creator's numeric mid (all require `bvid` in the query)

All video-identity comparisons in the extension and server must go through these helpers instead of ad-hoc URL string handling.

## Type Guards

Runtime guards are exported from the package root. For wire validation, use the top-level guards:

- `isClientMessage(value)` — the server validates inbound client frames with this
- `isServerMessage(value)` — the extension validates server frames with this; `isRoomState(value)` covers a bare room snapshot

The other exported guards (`isSharedVideo`, `isPlaybackState`, `isClientHelloPayload`, `isRoomMember`, `isErrorMessage`, and primitives such as `isRoomCode`, `isToken`, `isVideoId`, `isBilibiliUrl`, `isPlaybackPlayState`) exist to compose and test the message guards. Note that the exported `isSharedVideo` and `isPlaybackState` come from the client-message guard set and enforce client-payload limits — for example, `isSharedVideo` caps `sharedByMemberId` at 32 characters, while server-issued member ids are 36-character UUIDs — so a server-populated `room:state.sharedVideo` can legitimately fail them. Do not validate server frames with client-payload guards; `isServerMessage` / `isRoomState` internally apply the more lenient server-side shapes.

When adding or changing a message, update the corresponding guard and its accepted/rejected payload tests in the same change (see the checklist in [CONTRIBUTING.md](../../CONTRIBUTING.md)).
