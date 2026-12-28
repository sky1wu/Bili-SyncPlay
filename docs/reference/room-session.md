# Background room session

[English](./room-session.md) | [简体中文](./room-session.zh-CN.md)

[`RoomSession`](../../extension/src/background/room-session.ts) owns one phase per background worker. The [room controller](../../extension/src/background/room-session-controller.ts) performs the I/O and enforces entry deadlines. A socket opening and an action finding an already open socket both call `onSocketOpen()`. Only `nextRequest()` can consume the queued intent.

| Phase               | Transition                                                                | Allowed work                                                                      |
| ------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `idle`              | Create, join, or restore a saved invite                                   | A manual share can request a new room                                             |
| `create-pending`    | An open socket sends `room:create`                                        | Retry connection while the create is still unsent                                 |
| `creating`          | Wait for `room:created` and any replacement share                         | A newer queued share can use the same outstanding creation                        |
| `awaiting-share`    | The server accepted creation while a replacement share is reading its tab | Keep the latest full state and any newer playback update until the share is ready |
| `join-pending`      | A clean socket sends the popup's invite                                   | Keep the popup waiting through storage and connection probes                      |
| `joining`           | A matching `room:joined` establishes membership                           | Queue member deltas for the requested room                                        |
| `recovering`        | A new socket can present the saved invite and previous member token       | Reconnect with the existing backoff and allow the user to leave                   |
| `rejoining`         | The current socket receives `room:joined`, a rejection, or times out      | Retain the reconnect target and hide the cached roster                            |
| `awaiting-snapshot` | An accepted full `room:state` grants snapshot access                      | Update the profile, request state, or flush an already approved share             |
| `ready`             | An accepted full state or delta updates the snapshot                      | Show the roster, control playback, open the shared tab and authorize new shares   |

## Access and cancellation

- `access(connection)` checks the current WebSocket generation and writability. A confirmed member identifies one admission even when the same room, member ID and token are reused. Refresh work and tab lookups recheck that admission after waiting. Content notifications are built after `tabs.query` so an old disconnect or snapshot cannot overwrite a newer room. A closed shared tab frees its slot for a replacement. An intervening binding to another tab takes precedence. `view(connection)` projects the existing popup and content status. A manual join still shows transport status independently of its pending room code.
- [Playback delivery](../../extension/src/background/playback-delivery.ts) keeps an undelivered remote seek within the current admission. If ordinary progress overtakes it before tab discovery finishes, the latest position carries the seek only while the actor, share, rate and timeline remain continuous and no room revision is missing. A single tab can read that position without consuming the pending broadcast. Fan-out consumes it. The cache and storage keep the original frames.
- `saved()` writes only the existing session fields. Restoring a room requires both parts of its invite. A restored snapshot is a cache. Member changes can update it after the 5-second bootstrap queue expires, but only a full state enables playback. [Refresh scheduling](../../extension/src/background/room-refresh-controller.ts) stays per socket and starts bootstrap recovery after membership is accepted.
- A popup join has a 3-second deadline including preflight. A rejoin has 10 seconds from dispatch. Temporary rejection retires the failed rejoin socket and retries with 1–30 seconds of backoff. The retry counter resets on acceptance. A sent create keeps the popup busy for up to 10 seconds and is never automatically repeated.
- An implicit create belongs to the share that requested it. If its acknowledgement arrives while a replacement share is being validated, the room stays private until validation succeeds. Reuse the original frame arrival times, the regular revision checks and the member delta queue. Expiry, rejection or a failed replacement read retires the implicit create and its transport.
- Leaving clears the room immediately. Switching to a different endpoint also clears the room before saving the new address. An upgrade from `ws` to `wss` at the same host, path and query may change ports while preserving the reconnect target.
- A missing room, rejected invite, incompatible protocol or revoked member token ends the session. An error tagged for an obsolete share is ignored. A `Session replaced` close ends only the displaced connection. An administrator's reset also applies to its replacement within the same session. A new user action retires the old connection and its probes.

The [transition tests](../../extension/test/room-session.test.ts) exercise these permissions. The [controller tests](../../extension/test/room-session-controller.test.ts) cover dispatch races, cleanup, timeouts, queued shares and delayed snapshots.
