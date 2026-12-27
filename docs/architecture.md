# Architecture Overview

[English](./architecture.md) | [简体中文](./architecture.zh-CN.md)

This document orients contributors in the runtime architecture: what the moving parts are, how a playback change travels through the system, and where new code belongs. Module-boundary rules live in [CONTRIBUTING.md](../CONTRIBUTING.md); the wire protocol is specified in the [protocol reference](./reference/protocol.md).

## System Parts

| Part              | Location             | Runtime                                                                                 |
| ----------------- | -------------------- | --------------------------------------------------------------------------------------- |
| Browser extension | `extension/`         | MV3; service-worker background on Chrome/Edge, event-page background on Firefox 121+    |
| Sync server       | `server/`            | Node.js WebSocket server plus admin panel; optional Redis for multi-node deployments    |
| Protocol package  | `packages/protocol/` | Shared TypeScript types, type guards, and Bilibili URL normalization used by both sides |

## Sync Data Flow

```mermaid
flowchart LR
  page[Bilibili page<br/>content script] -->|chrome.runtime message| bg[Background worker]
  bg -->|WebSocket ClientMessage| server[Sync server]
  server -->|broadcast ServerMessage| bg2[Other members'<br/>background workers]
  bg2 -->|chrome.runtime message| page2[Other members'<br/>content scripts]
  page2 -->|apply state| video[Video player]
```

1. The content script detects playback changes (play, pause, seek, rate) on a supported Bilibili page.
2. It sends the change to the background worker via `chrome.runtime` messaging.
3. The background worker validates it, updates room state, and forwards it to the WebSocket server as a `playback:update`.
4. The server stamps `serverTime`, persists room state, and broadcasts to all room members (across nodes via the Redis room event bus when configured).
5. Receiving clients apply the playback state to their video player, correcting for clock offset.

The reverse path (someone else's update arriving) flows server → background → content script, where reconcile logic decides whether to seek, change rate, or toggle play state. An NTP-style `sync:ping` / `sync:pong` exchange maintains the clock offset (see the [protocol reference](./reference/protocol.md#clock-synchronization)).

## Extension

Each entry area follows the same shape: `index.ts` is assembly-only, runtime state lives in a dedicated store, and behavior lives in named controllers.

### Background (`extension/src/background/`)

State lives in `state-store.ts`. Key controllers:

| Controller                                       | Responsibility                                           |
| ------------------------------------------------ | -------------------------------------------------------- |
| `socket-controller.ts`                           | WebSocket connection, reconnection, health checks        |
| [`room-session.ts`](./reference/room-session.md) | Room transitions and access to membership and playback   |
| `room-session-controller.ts`                     | Room requests, deadlines, snapshot delivery and teardown |
| `room-refresh-controller.ts`                     | Coalesces state refreshes and retries per WebSocket      |
| `share-controller.ts`                            | Shared video and pending local shares                    |
| `clock-controller.ts`                            | NTP-style clock offset for playback sync                 |
| `tab-controller.ts`                              | Bilibili tab tracking, shared vs. local page switching   |
| `message-controller.ts`                          | Routes popup / content messages to handlers              |

Supporting modules handle server-message dispatch (`server-message-controller.ts`), the popup connection (`popup-state-controller.ts`, `popup-bus.ts`), the server URL lifecycle (`server-url-controller.ts`), persistence (`storage-manager.ts`), and a `chrome.alarms`-based reconnect fallback that survives service-worker suspension (`reconnect-watchdog.ts`).

### Content script (`extension/src/content/`)

State lives in `content-store.ts`. The main concerns are playback binding and broadcast (`playback-binding-controller.ts`, `playback-broadcast.ts`), applying and reconciling remote state (`room-state-apply-controller.ts`, `playback-reconcile.ts`, `soft-apply-controller.ts`), SPA navigation tracking (`navigation-controller.ts`), page-world bridging for player internals and festival pages (`page-bridge*.ts`, `festival-bridge.ts`), sharing (`share-controller.ts`, `auto-share-next-controller.ts`), and in-page toasts (`toast.ts`).

During a drag, `gesture-tracker.ts` records pointer movement and observes whether a trusted event changed the playhead. `seek-broadcast-controller.ts` coalesces intermediate updates until release. Only a confirmed user seek can retain `explicit-seek` on a delayed send. If intent is uncertain, the controller samples ordinary playback instead. A newer control, a video change or leaving the room invalidates pending work.

The reply to `content:playback-update` tells the page whether the worker forwarded its action. Only a room echo confirms it. A failed dispatch releases its own pending seek or rate change. Losing membership also retires pending work and the old playback versions, so a paused room can restore the same snapshot after reconnecting.

#### Local playback decisions

`sync-controller.ts` checks the playback phase and resolves the page identity. `playback-decision.ts` evaluates the current player once and returns a reason to ignore the event, enforce a remote pause, or publish a sample. Only `playback-publisher.ts` turns an accepted sample into a numbered message.

| Sample                                   | Delivery                                                                                                                                                                                                                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Explicit seek, rate change or user pause | Supersedes pending progress. A confirmed seek gesture can coalesce drag targets and retry once while waiting for a room echo.                                                                                                                                                    |
| Periodic `timeupdate` while playing      | Keep the latest sample per player while reserving one sequence. Recheck the play state and rate, then sample the position when the number arrives. Drop the sample on a new gesture, a remote apply, a change of player or a change of room. Never retry or extend local intent. |
| Other media events                       | Preserve transitions such as a stall, a resume or the end of a video. These events do not wait for a progress interval.                                                                                                                                                          |

The listener checks the sampling interval before reading page metadata. The server separately evaluates each update against the room's current timeline. A client-side sample category is never sent over the wire.

#### Playback phases

`playback-session.ts` owns transitions for membership notifications, page reads, navigation and snapshot outcomes. Each pass through `room-state-apply-controller.ts` commits one outcome synchronously. If the player or room changes during a read, its continuation cannot reopen playback delivery.

| Phase       | Entry                                                             | Outbound playback                                     |
| ----------- | ----------------------------------------------------------------- | ----------------------------------------------------- |
| `idle`      | The page knows there is no room                                   | Track local intent only, without a sequence or a send |
| `loading`   | Initial load or a new room, waiting for state                     | Closed                                                |
| `resolving` | In-room navigation or waiting for the video                       | Only a recent gesture can proceed to validation       |
| `restoring` | Membership interrupted, waiting for the new connection's snapshot | Closed. Discard offline player gestures on recovery   |
| `ready`     | The page processed a snapshot, including a no-op                  | Proceed to playback validation                        |

A deferred pause belongs to the queued snapshot. It stops duplicate reads without changing the page’s gesture permissions. Removing it releases the wait without a second state transition.

A same-room reconnect preserves navigation and natural-end evidence. Leaving or switching rooms retires room-scoped state and the retry history. The background still validates membership, the socket and the shared tab before forwarding.

### Popup (`extension/src/popup/`)

Local UI state lives in `popup-store.ts`; template, refs/render, actions, and the background port connection are separate modules (`popup-template.ts`, `popup-render.ts`, `popup-actions.ts`, `popup-port.ts`).

### Shared (`extension/src/shared/`)

Cross-area helpers: normalized video URL handling (`url.ts`, wrapping the protocol package), extension-internal message contracts (`messages.ts`), i18n strings (`i18n.ts`), and storage helpers (`storage.ts`). Anything needed by more than one entry area belongs here, not redefined per entrypoint.

## Server (`server/src/`)

`app.ts` is runtime assembly only; `index.ts` (room node) and `global-admin-index.ts` (dedicated admin process) are the two entrypoints.

| Layer               | Modules                                                                                                   | Responsibility                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Config              | `config/*`                                                                                                | Env / config-file parsing (the only place env vars are read)                   |
| Bootstrap           | `bootstrap/*`                                                                                             | Provider selection and dependency wiring                                       |
| Session handling    | `ws-session-handler.ts`, `message-handler.ts`, `rate-limit.ts`, `security.ts`, `origin.ts`                | Handshake checks, message validation, auth, rate limits                        |
| Room domain         | `room-service.ts`, `room-store.ts`, `playback-authority.ts`, `room-reaper.ts`, `room-index-reconciler.ts` | Room lifecycle, playback-state authority, expiry cleanup, room index reconcile |
| Multi-node plumbing | `redis-*.ts`, `room-event-bus.ts`, `admin-command-bus.ts`, `runtime-store.ts`, `node-heartbeat.ts`        | Redis-backed stores, cross-node fanout, command routing, heartbeats            |
| Admin               | `admin/*`, `admin-panel.ts`, `admin-session-store.ts`                                                     | Admin panel UI, routes, sessions, events, audit logs                           |

Every store and bus has a `memory` and a `redis` provider behind the same interface; the [multi-node guide](./operations/multi-node.md) describes which providers must be enabled for a multi-node topology.

### Member writes

Joining pins the invitation to a room instance through the admission write or reconnect read. Each subsequent request compares the room with the connection's original `deliveryId`. Both stores check the member's local session and token at the last synchronous step before writing. A stale member receives the existing `member_token_invalid` error at the storage boundary. Only a version conflict can trigger a write retry.

When the runtime uses Redis, the existing message-slot script checks the member-to-session binding and token before reserving a share or playback sequence. Profiles check the same binding inside the queued session write. An owner rename checks membership before changing the room and only updates the session after the room write returns.

| Room and member storage                 | Commit guarantee                                                                                                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Both in memory                          | The local membership check and room update run synchronously.                                                                                                            |
| Both on the same Redis URL              | The room compare-and-set script checks both member hashes in the runtime's namespace before writing, even if the request has timed out.                                  |
| Mixed providers or different Redis URLs | Each store checks its own state. There is no atomic check spanning them. A change in membership after the final check in one store cannot cancel a command in the other. |

A departing socket only produces a member-left delta if the shared view confirms the seat has no successor. A room switch preserves that verdict even if the new join fails. An uncertain departure requests a full state once the session index is clean. Full-state delivery pins the local socket, room instance and membership before the read and checks them again at send time, including the v1 member-event fallback.

### Playback updates

`message-handler.ts` applies one token bucket to all `playback:update` messages and broadcasts only committed updates. `room-service.ts` authenticates the member, claims the member/session/sequence tuple in that room for 10 seconds and validates the shared URL. A retry keeps the same claim. A commit or deliberate ignore consumes it. Validation and storage errors release it on a best-effort basis.

`playback-authority.ts` decides each write attempt from the server-stamped frame, current playback and local authority. The first matching row applies.

| Input                                                              | Decision if admitted | Cross-actor checks | Retry over progress | Authority after a change |
| ------------------------------------------------------------------ | -------------------- | ------------------ | ------------------- | ------------------------ |
| Explicit seek or rate change                                       | `control`            | Bypass             | Yes                 | From the resulting state |
| User-initiated pause without `naturalEnd`                          | `control`            | Apply              | Yes                 | Pause                    |
| Other pauses, natural end or buffering                             | `observation`        | Apply              | No                  | Pause                    |
| Steady playing, unchanged rate, no regression or gesture/end hints | `progress`           | Apply              | No                  | None                     |
| Other playing frames, including a user start                       | `observation`        | Apply              | No                  | From the resulting state |

The cross-actor checks reject follow-up frames during the 1.2 s authority window and playing frames more than 0.6 s behind. A steady frame neither renews authority nor generates an applied-event log. On a change, the first frame establishes play. Later frames give priority to pause/buffering, then an actual rate change, a seek and finally a resume. Some changes only generate a log.

Only `progress` stamps `progressVersion` atomically with the new room version. A control gets at most three write attempts. Each retry must see exactly one newer version, marked as progress by another member on the same video and room instance. Before each write, the service checks the local session binding, stamps a fresh server time and repeats arbitration. A share, even of the same URL, uses its own five-second member/URL/sequence claim and never stamps progress.

## Identity and State Lifetimes

- A room is identified by `roomCode`; joining requires the `joinToken` from the invite (`roomCode:joinToken`), and every subsequent room message requires the session-bound `memberToken` returned by join. A rejoin that presents a still-valid previous `memberToken` keeps its member identity and reuses that token; otherwise the server issues a new one. The extension presents its cached `memberToken` on automatic rejoin.
- Opening the WebSocket starts the rejoin. Only `room:joined` confirms membership and resets the reconnect backoff. The popup and content scripts receive a fresh roster after `room:state`. A timeout or temporary rejection retires the socket and schedules a retry with the stored credentials. An invalid invite, missing room or unsupported protocol ends the session.
- The extension splits persisted state by lifetime: `chrome.storage.session` holds room membership (cleared when the browser closes), `chrome.storage.local` holds `displayName` and `serverUrl`. Practical consequences are listed in the [development guide](./development.md#state-persistence).
- The background worker reserves a range of playback sequence numbers in `chrome.storage.session` before accepting messages. All tabs and documents share this counter. The content script samples and coalesces player events before requesting a number for each outgoing update. A pending target without a number cannot be acknowledged by an earlier sequence. A share gets its number when queued or sent, and a reconnect replays the same number. Gaps are valid, including after a worker restart.

## Where New Code Belongs

- New behavior goes into an existing named module or a new controller — never into a growing `index.ts`.
- New state goes behind the relevant store, not into a top-level mutable variable.
- Protocol changes go through `packages/protocol` with the versioning checklist in [CONTRIBUTING.md](../CONTRIBUTING.md).
- New server settings go through the config layer and must be documented in the [environment variable reference](./reference/security-env.md).
