# Multi-Node Deployment and Global Admin

[English](./multi-node.md) | [简体中文](./multi-node.zh-CN.md)

The server supports a full multi-node topology with shared admin sessions, shared event and audit streams, shared runtime indexes, cross-node room-state fanout, cross-node admin commands, and a dedicated global admin entrypoint.

## Core model

- end users connect to a single public URL such as `wss://sync.example.com`
- the edge layer handles TLS termination, reverse proxying, and connection distribution
- room nodes carry WebSocket traffic and health probes
- the global admin process serves `/admin` and `/api/admin/*`
- Redis backs shared persistence, runtime indexes, buses, and admin sessions

Recommended production topology:

- edge entrypoint: `Nginx`, `HAProxy`, `SLB/ALB`, or another reverse proxy / load balancer for TLS termination and WebSocket fan-in
- `room-node-a`: WebSocket room traffic plus health probes
- `room-node-b`: WebSocket room traffic plus health probes
- `global-admin`: `/admin` and `/api/admin/*`
- `redis`: shared persistence, runtime index, event bus, and command bus backend

The server does not implement L4/L7 load balancing inside the application process. Multi-node deployments require an external entrypoint layer that accepts user connections on a single public URL and forwards them to room nodes. End users should connect to one public address such as `wss://sync.example.com`, not pick node addresses manually.

> Note
> If you are only doing local development or one-node deployment, you can stay on the single-node setup. The rest of this section is mainly for production multi-node rollout.

For day-2 operations such as scaling, Redis incidents, admin credential rotation, and alert triage, see the
[multi-node operations runbook](../runbook/multi-node-operations.md).

## Minimum required shared settings

Recommended provider settings for a full multi-node rollout:

- `ROOM_STORE_PROVIDER=redis`
- `ADMIN_SESSION_STORE_PROVIDER=redis`
- `ADMIN_EVENT_STORE_PROVIDER=redis`
- `ADMIN_AUDIT_STORE_PROVIDER=redis`
- `RUNTIME_STORE_PROVIDER=redis`
- `ROOM_EVENT_BUS_PROVIDER=redis`
- `ADMIN_COMMAND_BUS_PROVIDER=redis`
- `NODE_HEARTBEAT_ENABLED=true`

Room node example:

```bash
BILI_SYNCPLAY_CONFIG=/etc/bili-syncplay/server.config.json \
PORT=8787 \
INSTANCE_ID=room-node-a \
ADMIN_SESSION_STORE_PROVIDER=redis \
ADMIN_EVENT_STORE_PROVIDER=redis \
ADMIN_AUDIT_STORE_PROVIDER=redis \
GLOBAL_ADMIN_ENABLED=false \
node server/dist/index.js
```

Dedicated global admin example:

```bash
BILI_SYNCPLAY_CONFIG=/etc/bili-syncplay/server.config.json \
GLOBAL_ADMIN_PORT=8788 \
INSTANCE_ID=global-admin \
ADMIN_SESSION_STORE_PROVIDER=redis \
ADMIN_EVENT_STORE_PROVIDER=redis \
ADMIN_AUDIT_STORE_PROVIDER=redis \
GLOBAL_ADMIN_ENABLED=true \
node server/dist/global-admin-index.js
```

If the admin UI should talk to a separate API origin, set `GLOBAL_ADMIN_API_BASE_URL=https://admin.example.com` and add the UI origin to `ALLOWED_ORIGINS`. The admin API only returns CORS headers for same-origin requests and origins explicitly included in that allowlist.

## Node role configuration matrix

| Role           | Typical process                     | External responsibility                                                           | Must be unique                                     | Must stay aligned                                                         | Recommended value / note               |
| -------------- | ----------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------- |
| `room-node`    | `server/dist/index.js`              | WebSocket, `/`, `/healthz`, `/readyz`                                             | `INSTANCE_ID`, bind address / port                 | `REDIS_URL`, shared `*_PROVIDER` values, security and rate-limit settings | `GLOBAL_ADMIN_ENABLED=false`           |
| `global-admin` | `server/dist/global-admin-index.js` | `/admin`, `/api/admin/*`                                                          | `INSTANCE_ID`, `GLOBAL_ADMIN_PORT`                 | `REDIS_URL`, admin auth settings, shared provider settings                | `GLOBAL_ADMIN_ENABLED=true`            |
| `edge`         | `nginx` / `haproxy` / cloud LB      | TLS termination, single public entrypoint, reverse proxy, connection distribution | public hostname, certificate, upstream definitions | backend node list                                                         | end users connect only to the edge URL |
| `redis`        | `redis-server`                      | shared persistence, runtime indexes, buses                                        | instance address, password, ACL                    | every node must point to the same Redis                                   | production should keep it private      |

## Which settings must match and which must differ

### Shared across nodes

Settings that should stay aligned across every room node and the global admin process:

- `REDIS_URL`
- `ROOM_STORE_PROVIDER=redis`
- `ADMIN_SESSION_STORE_PROVIDER=redis`
- `ADMIN_EVENT_STORE_PROVIDER=redis`
- `ADMIN_AUDIT_STORE_PROVIDER=redis`
- `RUNTIME_STORE_PROVIDER=redis`
- `ROOM_EVENT_BUS_PROVIDER=redis`
- `ADMIN_COMMAND_BUS_PROVIDER=redis`
- `NODE_HEARTBEAT_ENABLED=true`
- correctness-sensitive room, security, and rate-limit settings such as `MAX_MEMBERS_PER_ROOM`, `MAX_MESSAGE_BYTES`, and `ALLOWED_ORIGINS`
- admin auth settings such as `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH`, and `ADMIN_SESSION_SECRET`

### Unique per node

Settings that must differ per process or by role:

- `INSTANCE_ID`: every process must use a unique value such as `room-node-a`, `room-node-b`, or `global-admin`
- `PORT`: used by each room node
- `GLOBAL_ADMIN_PORT`: used only by `global-admin`
- `GLOBAL_ADMIN_ENABLED`: `false` on room nodes, `true` on the dedicated admin process
- bind addresses, firewall rules, systemd unit names, and log paths

## Two-server deployment example

If you currently have only two machines, a practical rollout looks like this:

- server 1: `Nginx + Redis + room-node-a + global-admin`
- server 2: `room-node-b`

### Port layout

Suggested port layout:

| Machine  | Role           | Suggested bind                      | Publicly exposed | Notes                    |
| -------- | -------------- | ----------------------------------- | ---------------- | ------------------------ |
| server 1 | `nginx`        | `80/443`                            | yes              | single public entrypoint |
| server 1 | `room-node-a`  | `127.0.0.1:8787` or private IP      | no               | proxied by the edge      |
| server 1 | `global-admin` | `127.0.0.1:8788` or private IP      | no               | proxied by the edge      |
| server 1 | `redis`        | `127.0.0.1:6379` or private IP      | no               | allow only node access   |
| server 2 | `room-node-b`  | private IP such as `10.0.0.12:8787` | no               | proxied by server 1 edge |

### Environment examples

Example room node environment on server 1:

```bash
BILI_SYNCPLAY_CONFIG=/etc/bili-syncplay/server.config.json \
PORT=8787 \
INSTANCE_ID=room-node-a \
REDIS_URL=redis://10.0.0.11:6379 \
ROOM_STORE_PROVIDER=redis \
ADMIN_SESSION_STORE_PROVIDER=redis \
ADMIN_EVENT_STORE_PROVIDER=redis \
ADMIN_AUDIT_STORE_PROVIDER=redis \
RUNTIME_STORE_PROVIDER=redis \
ROOM_EVENT_BUS_PROVIDER=redis \
ADMIN_COMMAND_BUS_PROVIDER=redis \
NODE_HEARTBEAT_ENABLED=true \
GLOBAL_ADMIN_ENABLED=false \
node server/dist/index.js
```

Example room node environment on server 2:

```bash
BILI_SYNCPLAY_CONFIG=/etc/bili-syncplay/server.config.json \
PORT=8787 \
INSTANCE_ID=room-node-b \
REDIS_URL=redis://10.0.0.11:6379 \
ROOM_STORE_PROVIDER=redis \
ADMIN_SESSION_STORE_PROVIDER=redis \
ADMIN_EVENT_STORE_PROVIDER=redis \
ADMIN_AUDIT_STORE_PROVIDER=redis \
RUNTIME_STORE_PROVIDER=redis \
ROOM_EVENT_BUS_PROVIDER=redis \
ADMIN_COMMAND_BUS_PROVIDER=redis \
NODE_HEARTBEAT_ENABLED=true \
GLOBAL_ADMIN_ENABLED=false \
node server/dist/index.js
```

Example global admin environment on server 1:

```bash
BILI_SYNCPLAY_CONFIG=/etc/bili-syncplay/server.config.json \
GLOBAL_ADMIN_PORT=8788 \
INSTANCE_ID=global-admin \
REDIS_URL=redis://10.0.0.11:6379 \
ROOM_STORE_PROVIDER=redis \
ADMIN_SESSION_STORE_PROVIDER=redis \
ADMIN_EVENT_STORE_PROVIDER=redis \
ADMIN_AUDIT_STORE_PROVIDER=redis \
RUNTIME_STORE_PROVIDER=redis \
ROOM_EVENT_BUS_PROVIDER=redis \
ADMIN_COMMAND_BUS_PROVIDER=redis \
NODE_HEARTBEAT_ENABLED=true \
GLOBAL_ADMIN_ENABLED=true \
node server/dist/global-admin-index.js
```

### Weighting advice

If the edge machine also carries `room-node-a`, `global-admin`, and `redis`, it will usually absorb more network and CPU pressure than the other nodes. In that case, prefer `least_conn` at the edge and consider giving the remote room node a higher weight rather than splitting long-lived WebSocket traffic 1:1.

Redis key families used by the multi-node control plane:

- `bsp:room:*`, `bsp:rooms-by-expiry`: persisted room base state. `bsp:rooms-by-expiry` holds every room scored by its expiry (`+inf` when the room does not expire) and is the single source for listing, counting and reaping.
- `bsp:room-index-orphans`, `bsp:room-index-orphans-queue`: durable, tokened runtime-cleanup claims for room-index entries whose room body is already gone, plus their bounded rotating delivery index. Both room nodes and global-admin must have read/write ACL access to both keys. Back them up together. Monitor `HLEN bsp:room-index-orphans`; a value that only grows means room-node reaping or runtime teardown is not settling. Once initialized, the queue's `ZCARD` is normally the hash length plus one reserved sequence member; persistent drift identifies a partial write, wrong key type, or ACL problem.
- `bsp:room-index`, `bsp:room-expiry`: no longer written or read. They are left in place untouched.

  **Rolling back** to a build that still reads them needs one step first: that build rebuilds `bsp:room-index` from room bodies on startup, but has no equivalent repair for `bsp:room-expiry`, so rooms whose expiry was set while this build was live would never be reaped. The order is: **stop every node on this build**, run `REDIS_URL=... node server/scripts/rebuild-legacy-room-expiry.mjs` (`DRY_RUN=1` to preview), then start the old build. The scan is a batched read rather than a snapshot, so a node still serving requests could change a room's expiry after the script read it. The script ships in the runtime image. Because every node must already be stopped, run it as a one-off container rather than `docker exec` — there is no running container left to exec into:

  ```bash
  docker run --rm --network <your-network> \
    -e REDIS_URL=redis://<redis-host>:6379 \
    -e REDIS_NAMESPACE=<your-namespace> \
    <the-same-image-tag> \
    node server/scripts/rebuild-legacy-room-expiry.mjs
  ```

  It is idempotent and touches neither room bodies nor `bsp:rooms-by-expiry`.

  Before rolling out this build, grant every room node and global-admin read/write access to `bsp:rooms-by-expiry` and `bsp:room-index-orphans*`; otherwise bootstrap reconciliation, room listing repair, and expiry sweeps can fail. The **first rollout of the orphan handoff is not a normal rolling upgrade**: an old room-store holder can still prune a code without creating a claim. Drain traffic and stop every old room node and global-admin before starting any new one; later upgrades in which both versions already implement the handoff may roll normally.

  A pre-shutdown `HLEN=0` is also **not** a safe rollback barrier: shutdown stops the reaper before the reconciler. Drain traffic and stop every current room node and global-admin, then check the hash. Only a zero observed after all processes have exited is stable. If claims remain, start one current room node isolated from traffic, wait for successful reaper sweeps until the hash reaches zero, stop it cleanly, and check again after exit; repeat or abort the rollback if the post-stop check is nonzero. Then run the legacy rebuild above and start the old build. Older builds ignore both handoff keys; retain them in backups because deleting them discards any outstanding cleanup claim.

- `bsp:announcement` stores the current notice with a TTL. Check [read and write access](./deployment.md) for room nodes and the admin API before rollout.
- `bsp:runtime:*`: shared sessions, room members, blocked member tokens, and node heartbeats
- `bsp:admin:session:*`: shared admin bearer sessions
- `bsp:events`: runtime event stream
- `bsp:audit-logs`: admin audit stream
- `bsp:room-events`: room event bus channel
- `bsp:admin-command:*`, `bsp:admin-command-result:*`: admin command channels
