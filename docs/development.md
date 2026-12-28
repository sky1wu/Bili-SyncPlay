# Development Guide

[English](./development.md) | [简体中文](./development.zh-CN.md)

Developer reference for Bili-SyncPlay: local commands, dependency audit gate, benchmarks, code organization, contribution constraints, runtime behavior, state persistence, troubleshooting, and release packaging. For the project overview and quick start, see the [README](../README.md).

## Local Development

Install dependencies:

```bash
npm install
```

Before running repository checks locally, make sure dependencies have been installed with `npm install`. In CI, use `npm ci` for a clean lockfile-based install before running the same checks.

Recommended root workspace commands:

```bash
npm run lint
npm run format:check
npm run typecheck
npm run build
npm test
```

Useful command matrix:

- `npm run lint`: run repository-wide ESLint checks
- `npm run lint:fix`: apply safe ESLint fixes
- `npm run format`: rewrite files with Prettier
- `npm run format:check`: verify formatting without rewriting
- `npm run typecheck` checks sources and tests in protocol, server, extension, admin-ui and e2e. The extension test project also checks the weak-network driver's share request against the popup message type.
- `npm run build` builds protocol, server, extension and admin-ui in order.
- `npm test` runs audit gate tests, script tests and workspace suites. See [end-to-end tests](#choosing-an-end-to-end-test) to run browser scenarios.
- `npm run audit`: run the dependency audit gate, failing on unallowlisted `high` or `critical` vulnerabilities
- `npm run test:audit-gate`: run unit tests for the dependency audit gate
- `npm run test:server:redis` runs server Redis regression tests. Run `npm run build -w @bili-syncplay/protocol` first and supply `REDIS_URL` for a dedicated test instance.

Development constraints:

- Keep entry files thin and keep shared rules in a single source of truth.
- Install dependencies with `npm install` before running local checks; use `npm ci` in CI before the same verification flow.
- Run `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run build`, and `npm test` before committing changes.
- See [CONTRIBUTING.md](../CONTRIBUTING.md) for the full contribution and refactoring constraints.

## Dependency Audit Gate

CI runs `npm run audit` after `npm ci`. The gate executes `npm audit --json --audit-level=high` and fails when any `high` or `critical` vulnerability is not covered by an active entry in [`audit-allowlist.json`](../audit-allowlist.json).

When a high-severity audit finding appears:

1. Prefer updating or replacing the vulnerable dependency and commit the resulting lockfile change.
2. If a fix is not available yet and the risk has been reviewed, add a short-term allowlist entry using the ID printed by the audit gate:

```json
{
  "id": "npm:<package>:<advisory-source>",
  "expires": "YYYY-MM-DD",
  "reason": "Why this is accepted temporarily and how it will be removed"
}
```

3. Keep the expiry date short. Expired, malformed, or missing-expiry entries fail the gate automatically.
4. Remove the allowlist entry in the same change that fixes or removes the vulnerable dependency.

## Choosing an end-to-end test

Before connecting a dedicated Windows VM, follow the [isolation and offline preflight guide](operations/windows-browser-runner.zh-CN.md) (Chinese). The preflight checks the local environment only. Stable browsers and live-site tests require separate evidence.

Run these commands from the repository root with Node.js 22.22 or later. Start with `npm ci` in a clean checkout. The root scripts build the protocol package as needed and build the admin UI for suites that use it.

| What to check              | Root command                          | Scope                                                                                                                                 |
| -------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Server protocol            | `npm run test:e2e`                    | Node WebSocket clients and one in-memory server. Covers create, join, share, playback updates and leave. No browser or Redis required |
| Quick extension check      | `npm run test:e2e:browser:smoke`      | Two isolated Chromium clients run `journey` and `late-join`. No Redis required                                                        |
| Full browser gate          | `npm run test:e2e:browser`            | 55 scenarios across smoke, pages, playback and recovery, and admin. Requires Redis                                                    |
| Popup and pages            | `npm run test:e2e:browser:pages`      | 15 scenarios with local page fixtures. No Redis required                                                                              |
| Playback and recovery      | `npm run test:e2e:browser:resilience` | 24 scenarios. The full domain requires Redis                                                                                          |
| Admin UI and announcements | `npm run test:e2e:browser:admin`      | 14 scenarios with the local admin UI and extension. No Redis required                                                                 |
| Check the test environment | `npm run test:e2e:infra`              | Builds, browser startup, certificates, Redis probe and diagnostics                                                                    |

`npm test` includes server tests and self-tests for the browser harness. It does not run the full browser matrix. Smoke, domain and single-scenario results cannot satisfy the full gate. The old `test:e2e:smoke:plan` script only printed a plan and has been removed.

### Local Windows browser checks

Use a clean, trusted local Git checkout on Windows x64 with Node.js 22.22+, Git, Windows PowerShell 5.1, CIM and the selected stable browser. Use a path without commas and keep Windows dependencies separate from WSL. Replace the example path below. The commands work from any directory.

| Browser        | Default installation                                           | Report             |
| -------------- | -------------------------------------------------------------- | ------------------ |
| Google Chrome  | `C:\Program Files\Google\Chrome\Application\chrome.exe`        | `chrome-local.zip` |
| Microsoft Edge | `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` | `edge-local.zip`   |

```powershell
$repo = 'C:\work\Bili-SyncPlay'
npm.cmd --prefix $repo ci
npm.cmd --prefix $repo run test:e2e:windows:chrome
npm.cmd --prefix $repo run test:e2e:windows:edge
```

- Use a credential-free local shell. The command rejects `CI` and environment names starting with `GITHUB_`, `RUNNER_` or `ACTIONS_` to prevent accidental use. Keep this command out of Actions and external PRs. [Dedicated runner acceptance](operations/windows-browser-runner.zh-CN.md) (Chinese) is separate.
- Each command builds the current commit in isolation and uses a fresh profile. It checks the extension worker, the `popup.html` tab and its private loopback address, the page bridge and the share button on a local fixture. Media stays muted and unloaded.
- Only the temporary headless Chrome process gets `--enable-unsafe-extension-debugging`. The harness calls [Extensions.loadUnpacked](https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/domains/Extensions.pdl) over the launch pipe and checks the enabled state, directory and worker ID. Edge uses `--load-extension`. Two-client tests also use temporary loopback debugging ports to observe popups and playback broadcasts. Never enable these options on personal profiles. A failed load stops the test without browser fallback.
- Require exit code 0 and `ok: true` in `metadata.json` in the corresponding archive under `.tmp/e2e-artifacts/<runId>/`. Check product, version, loader, commit and extension SHA-256. Only verified files enter the archive. Check `steps.json` on failure. Cleanup or scanning failures can prevent packaging. Keep work directories, raw logs and other runs out of uploads.

After setup, run `node --import tsx --test packages/e2e/test/windows-chrome.manual.ts` from the checkout root to verify a successful load before checking cleanup after Chrome rejects a directory without a manifest. Use `windows-edge.manual.ts` for page crashes, early exits and slow closes on Edge. The default `npm test` never starts either browser.

#### Chrome and Edge two-client sync

Put FFmpeg with `testsrc2`, `sine`, VP8 and Opus support on `PATH` in the current shell. No Redis or system certificate changes are needed.

```powershell
npm.cmd --prefix $repo run test:e2e:windows:chrome:sync
npm.cmd --prefix $repo run test:e2e:windows:edge:sync
```

Each command uses two fresh profiles of the selected browser with the same isolated build. Real toolbar popups connect to a private loopback WebSocket server. The owner creates a room, the member joins with the button, and the owner shares a fixture video, plays, seeks forward five seconds, switches to 1.5× and pauses. The member then leaves. The invitation passes in memory from the popup state response. This scenario leaves the system clipboard untouched. Chromium still covers the copy button.

Check the evidence for each browser separately.

- `metadata.json` identifies `windows-chrome-sync` or `windows-edge-sync` with scope `manual-dual-client-sync`.
- In `playback.json`, `observations.beforePlay` records both players muted, paused and without user activation or fixture play calls. Inspect the samples, frames and broadcasts for all four controls.
- All eight operations in `evidence.json` must pass. Each playback control requires at least 650 ms of continuous agreement between players and a matching update and peer snapshot. The live site, Firefox and protected runners require separate acceptance.

#### WSL server and Windows browser clock drift

Use the Windows checkout and two-client prerequisites above. The WSL `Ubuntu` distribution must see that checkout, support loopback forwarding and have Node.js 22.22+ available. If Node.js is absent from the non-interactive Bash `PATH`, the launcher tries nvm in the home directory with an installed Node.js 22.

Run these commands from Windows for `chrome`, then repeat for `edge`. Inspect each run separately. The middle command should exit 1.

```powershell
$browser = 'chrome'
npm.cmd --prefix $repo run test:e2e:windows:clock -- $browser
npm.cmd --prefix $repo run test:e2e:windows:clock -- $browser --legacy
npm.cmd --prefix $repo run test:e2e:windows:clock -- $browser
```

- Each run builds the protocol and server, loads `server/dist/app.js` from that checkout in WSL and creates a new in-memory service, room and profiles. Only the test server clock changes. After two calibration samples per client at a fixed +5 seconds, the offset falls linearly to zero over 30 seconds. Both system clocks remain untouched.
- `--legacy` backs up the compensation code in the disposable source copy, substitutes the old extrapolation and restores the copy after building. A nonzero exit alone cannot establish that the old algorithm failed as expected.
- Check `metadata.json` and `steps.json` in three separate archives. The first and last must exit 0 with `ok=true` and `clockVerdict=converged`. The middle run requires `wsl-clock-legacy`, `ok=false`, `failureKind=assertion` and `clockVerdict=sustained-overprediction`. Both `clock-evidence` and `checkout-after` must pass, and `clock-convergence` must fail. Setup, calibration, sampling, cleanup or packaging failures invalidate the control.
- `playback.json` contains both sets of `pongs`, versioned frames, actual member compensation durations, paired player samples and `observations.windows`. Each lagged window needs a matching owner update and member snapshot plus at least 650 ms of continuous samples. The oracle compares same-clock durations, diagnostic offsets and media positions. The control requires both the compensation and the minimum member lead to exceed 450 ms in every window.

#### Firefox two-client sync

**Run manually in a trusted, isolated Windows x64 test environment only.** Firefox 158 rejects ordinary WebDriver and BiDi navigation to `moz-extension:` pages. This command requires an explicit [geckodriver browser UI permission](https://source.firefox.dev/docs/testing/geckodriver/Flags.html#allow-system-access). The driver gains the system access of the Firefox parent process. Fresh profiles and loopback listeners cannot contain that privilege. Keep this command away from personal profiles, external PRs, shared hosts and credentials. Default tests and Actions never launch this driver.

- Prepare a clean checkout, Node.js and FFmpeg as above. Use `C:\Program Files\Mozilla Firefox\firefox.exe` and [geckodriver 0.37.1 win64](https://github.com/mozilla/geckodriver/releases/tag/v0.37.1). Extract the driver to a trusted tools directory. The launcher checks the executable SHA-256.
- WSL Ubuntu needs OpenSSL and `/usr/bin/certutil` from `libnss3-tools`. For a different trusted installation, set `E2E_WSL_CERTUTIL` to its absolute Linux path. Avoid the Windows utility with the same name.

```powershell
$env:E2E_GECKODRIVER = 'C:\tools\geckodriver.exe'
npm.cmd --prefix $repo run test:e2e:windows:firefox -- --allow-system-access
```

Each run packs the current Firefox build as a temporary XPI and checks the event page, random UUIDs and exact allowed origins in two fresh profiles. Only their NSS databases trust the test CA. Each profile has its own loopback proxy for the video and API fixtures. BiDi checks response markers for the current run. Certificate verification stays enabled and direct fallback is disabled. System hosts and trust stores remain unchanged.

The scenario creates and joins a room in `popup.html` tabs, shares via the injected page button and checks `ws://localhost`, muted playback without warm-up, play, seek, 1.5× rate, pause and leave. Toolbar popups and the live site require separate checks.

Require exit code 0 and verify `windows-firefox-sync`, `ok=true`, two distinct extension origins and the XPI digest in `metadata.json` inside `.tmp/e2e-artifacts/<runId>/firefox-local.zip`. Review eight operations in `evidence.json` and paired samples in `playback.json`. Diagnostics contain video-only images, event-page and driver labels, command path templates, console types and server events. They exclude Playwright traces, raw HAR, headers, response bodies and console text.

### Public Bilibili canary

**This command visits the live site.** Run manually from a trusted, clean, credential-free Windows x64 checkout with stable Chrome at its default location. Install dependencies as in [local Windows browser checks](#local-windows-browser-checks). The command takes no arguments or login profile and stays out of PR checks.

```powershell
npm.cmd --prefix $repo run test:e2e:windows:live
```

The canary visits three [fixed targets](../packages/e2e/src/live-policy.ts) in order. It checks the standard video and festival page before the episode, where a login gate may stop the run. Each gets one navigation, a fresh signed-out profile and a local in-memory server. Visits run sequentially at least 15 seconds apart. After checking site and media availability, the canary verifies the page bridge, share button and video identity. It creates a room through the extension popup page, shares only to that local room via the injected button and checks playback, seek, 1.5× rate and pause against the local server. The festival player must corroborate the BVID and CID.

A CAPTCHA, access challenge or login gate stops the run without retry or interaction. Inspect `results` and `notRun` in the terminal summary and `metadata.json` and `steps.json` in each `.tmp/e2e-artifacts/<runId>/chrome-live-local.zip`. The report excludes screenshots, document text, headers and raw logs.

The `accessSignals` field in `metadata.json` records fixed categories only. A corner prompt counts as `login-hint` and allows the check to continue only when the player is available and unobstructed with no required login. A required sign-in, a modal, an overlay, a focused login control or an unavailable player with a login panel stops the run with `login-required`, `login-modal`, `login-overlay`, `login-focus` or `login-no-player`. The check never interacts with login prompts. A `video_shared` server event confirms delivery only. Playback still needs its own checks.

Use two fields in the same `metadata.json` to investigate an external block.

- `navigation` lists main document responses in order, with status, route category and whether the request followed an HTTP redirect. A single `target` 404 means the target returned 404 directly. For a 302 followed by a 404 with `redirected=true`, check the destination category, such as `other-path` or `other-origin`. A `changed-query` label only indicates a query change. The report omits redirect URLs and query values.
- `overlayReasons` explains `login-overlay`. Each check records its first match in this order. The login panel overlaps the video (`panel-overlap`), the video or an ancestor has `inert` (`player-inert`), or the video center hits no element (`no-center-hit`), an element outside the player (`outside-player`) or an unrecognized layer inside it (`unknown-player-layer`). These observations alone cannot prove that sign-in is required.

| Exit | Meaning                                                                                                       |
| ---- | ------------------------------------------------------------------------------------------------------------- |
| 0    | All three pages `passed`                                                                                      |
| 2    | At least one `external-blocked` and no product failure. Unvisited pages remain untested                       |
| 1    | A `product-failed` result or a setup, cleanup or reporting error. Infrastructure errors yield no site verdict |

Keep the first result when public pages change, disappear or impose regional restrictions. Review the cause before changing targets. Login checks, scheduled alerts and release gates are separate work. For offline adapter checks, use a WSL checkout with Chromium and FFmpeg. From its root run `npm run build -w @bili-syncplay/protocol` and `node --import tsx --test packages/e2e/test/live.manual.ts`. These tests intercept external requests and use local fixtures only.

### Browser setup

On Linux or WSL, install OpenSSL, NSS `certutil` (Ubuntu package `libnss3-tools`) and FFmpeg with VP8 and Opus support. After `npm ci`, install the Chromium build selected by the lockfile.

```bash
node node_modules/playwright-core/cli.js install --no-shell chromium
```

### Redis modes

- **Managed (default)**. Leave `REDIS_URL` unset. Install both `redis-server` and `redis-cli` 7.x (Ubuntu packages `redis-server` and `redis-tools`). Each scenario that needs Redis starts a temporary process on a random loopback port with RDB and AOF disabled, then removes the process and directory. No persistent local service is needed.
- **External**. Supply and manage a dedicated Redis 7 test instance via `REDIS_URL`. Avoid everyday development, shared or production instances. Browser scenarios in this mode need no local Redis executables. They clean only their own `bsp:e2e:<runId>:` prefix. Allow health checks, reads, writes, scans and deletion, plus scripting and Pub/Sub for the room service. Connection or cleanup failures fail the check. There is no in-memory fallback.
- **GitHub Actions**. The `browser-e2e` job requires external mode and owns a pinned Redis service container. The parallel `redis-integration` job tests the server separately. It cannot supply the browser job's Redis instance or satisfy the browser gate.

The full matrix in either local mode must cover Redis-backed server restart (`restart`), cross-node ownership recovery (`resync`) and offline member cleanup (`reaper`, REQ-F037). The `memory-restart` control checks loss of the room and earns no recovery credit. See the [full matrix and reports](#m5-full-browser-check).

## M0 browser feasibility probe

Run from the repository root on Linux or WSL after installing project dependencies. On Ubuntu 24.04 install `ffmpeg` with VP8 and Opus, `openssl`, `libnss3-tools`, `redis-server`, `redis-tools`, `xvfb` and `xauth`. Setup needs network access. The probe uses loopback services and generated media.

```bash
npm run bench:weak-network:setup
npm run bench:browser-spike -- --blank
npm run bench:browser-spike
npm run bench:browser-spike -- --audible
npm run bench:browser-spike -- --clock
xvfb-run -a npm run bench:browser-spike -- --headed
```

The blank mode checks launch and teardown. The default run checks a disposable Redis process, two isolated Chromium profiles, TLS, WSS, action popups, clipboard, worker recovery and player controls. Use `--audible` to require a real autoplay rejection or `--clock` for a drifting test server clock. Those modes and `--blank` are mutually exclusive. Always run `--headed` inside a dedicated Xvfb display to avoid overwriting the desktop clipboard. Keep raw protocol logging disabled.

Use `npm run --silent bench:browser-spike` for JSON on stdout. Trust is scoped to temporary browser homes with isolated NSS databases. M0 is independent of the browser matrix Redis mode. Except in blank mode, the probe uses local `redis-server` and `redis-cli` to check a temporary instance even when `REDIS_URL` is set. Its room server uses memory. See the [probe results and limits](./design/automated-real-browser-testing-design.zh-CN.md#m0-验证结果) for the scope of these representative scenarios.

## M1 infrastructure checks

Follow [browser setup](#browser-setup) to install dependencies and Chromium. The `clients` scenario uses the selected [Redis mode](#redis-modes). No online accounts are needed.

```bash
npm run test:e2e:infra
npm run test:e2e:infra -- --scenario clients
npm run test:e2e:infra -- --scenario trace
npm test -w @bili-syncplay/e2e
```

The first command runs both scenarios. Unknown selections fail. The credential-free `trace` scenario produces a Playwright trace. The `clients` scenario builds both targets, opens two Chromium profiles, verifies WSS, creates a room via the action popup, restarts the worker and exercises eleven page fixtures. It disables raw traces. Redis runs as a temporary local process by default. Set `REDIS_URL` only for a dedicated test instance with PING, read/write, SCAN and UNLINK permissions. Cleanup removes only this run's keys.

The runner prints the retained `.tmp/e2e-artifacts/<runId>/` path and removes runtime files. Inspect `metadata.json`, `steps.json` and `summary.md`. Sensitive runs include masked screenshots, playback samples, event categories, `catalog.json` and `evidence.json`. Never upload a rejected run. Root tests and type checking include the workspace tests. Browser checks run separately.

The [requirements table](./design/automated-real-browser-testing-requirements.zh-CN.md#51-用户操作优先级与稳定键) drives the catalog. Review key, priority and policy changes before updating the digest in `packages/e2e/test/catalog.test.ts`. The infrastructure check validates real evidence for room creation only.

## M2 two-browser smoke test

Run at the repository root on Linux or WSL with Node 22.22+, OpenSSL, `libnss3-tools` and system FFmpeg with VP8 and Opus. Two isolated headless Chromium instances use local media, a temporary WSS certificate and an in-memory server. No Redis, account or live site is needed.

```bash
npm run test:e2e:browser:smoke
npm run test:e2e:browser:smoke -- --scenario journey
npm run test:e2e:browser:smoke -- --scenario late-join
npm run test:e2e:browser:smoke -- --scenario audible
```

The default command runs the first two scenarios. Unknown selections, missing evidence, cleanup errors and exceeding five minutes fail the command.

- `journey` saves and reopens server settings in both action popups, creates a room, copies and enters an invitation, joins, shares and checks automatic navigation. The owner plays, seeks, switches to 1.5× and pauses. The member leaves. Both popups, admin API, real players and playback traffic are checked.
- `late-join` holds incoming owner updates at the server while playback continues at 1.5×. The joining browser must catch up from a snapshot at least 1.6 seconds old. Check the age-adjusted position using local monotonic elapsed time and compare it with the owner's actual position before resuming reads.
- `audible` is a separate negative control. Only the receiver starts unmuted. Binding must succeed before native playback rejects with `NotAllowedError` and leaves the receiver paused.

The two default scenarios verify 11 distinct operation keys. The [oracles](../packages/e2e/src/oracles.ts) require 650 ms of stability, 450 ms playing or 150 ms paused position tolerance, and at most 16 outgoing updates per control. Stalls, rate mismatches and sample gaps reset the window. Unexpected feedback, regressing sequence numbers and oscillation fail the test.

Inspect `playback.json`, `steps.json`, `evidence.json` and masked screenshots under `.tmp/e2e-artifacts/<runId>/`. The local smoke command reports CPU time and peak memory for the Node coordinator. CI runs both smoke scenarios first in the full matrix. A failure or a duration over five minutes prevents the remaining scenarios from starting.

See [browser health and pre-tag checks](operations/browser-health.zh-CN.md) for first-attempt budgets, triage, isolated runner prerequisites and offline exercises.

## Bounded two-browser model

Prepare Chromium and FFmpeg as for smoke, then run `npm run test:e2e:browser:model -- --seed 701 --steps 18` from the repository root. Seeds range from 1 to 4294967295. The step limit is 9 to 18. After room creation, invite copy, join and share, the model selects legal play, pause, seek and persistent rate changes. The member leaves after both players pause. The 90-second budget is checked at operation boundaries. Pending work keeps its own timeout and cleanup.

Inspect `.tmp/e2e-artifacts/<runId>/model.json` for the plan, checks, successful transition counts and replay command. On failure the observed prefix includes the failing action. Replay on the same commit with the same seed and limit. Compare `steps.json`, `evidence.json` and paired samples in `playback.json` in order. Unexecuted steps and diagnostic replays earn no gate credit. See the [fixture drift runbook](operations/browser-fixtures.zh-CN.md).

## M3 popup, pages and navigation

Use the same Linux/WSL tools and Chromium installation as M2. From the repository root run the suite or select one diagnostic scenario.

```bash
npm run test:e2e:browser:pages
npm run test:e2e:browser:pages -- --scenario navigation
```

- `addresses`, `default-address`, `failures`, `settings`, `confirmation`, `bootstrap` exercise popup actions, storage, clipboard, pending states, errors and cold starts.
- `identities-0` through `identities-3` cover injection, identity, title, share button and delivery across nine page families. Grouping respects the server's share rate limit.
- `navigation` and `auto-next` check unshared playback isolation, stale identities, history, rapid SPA changes and natural episode endings.
- `metadata` and `canplay` hold different stages of media readiness past initial echo protection. After two seeks, both players and the room must stay paused at 10 seconds with no stale write from the member. `page-ui` checks drag, popover, fullscreen and remote toasts.

The suite verifies each scenario separately, then compares the union with the 105 keys in F010–F018, F020 and F024–F028. A selected run validates only its own scope. See the M1 output directories for evidence. All pages use local fixtures.

Only `bootstrap` runs a separate diagnostic copy with a gate on real profile reads and controlled delivery of real port and query responses. It checks the original build digest again afterwards. Other scenarios use the production build. Same-site navigation may retain prior user activation. Subsequent pages still enforce initial mute and media event checks. First loads retain the strict activation check.

## M3 playback and recovery

Use the M2 browser setup. The suite uses the selected [Redis mode](#redis-modes). Selecting `hold` checks the long press alone and skips Redis recovery scenarios.

```bash
npm run test:e2e:browser:resilience
npm run test:e2e:browser:resilience -- --scenario hold
```

The suite runs 24 scenarios sequentially and checks 62 distinct operation keys. Selecting one scenario verifies only its own evidence.

- `duplex-owner`, `duplex-member`, `hold` and `buffer` cover controls in both directions, keyboard fast-forward during rate correction, media events, player replacement and natural endings.
- `weak-spike`, `weak-backlog`, `weak-jitter` and `weak-sustained` measure recovery, including a server clock step. `weak-owner` and `weak-member` hold downstream frames until each control hits the delay.
- `weak-periodic` delays both downlinks by 3.2 seconds for the first 4.45 seconds of two 10.5-second cycles. It rejects a rewind over one second between consecutive samples on either player, including when both rewind together. After recovery, a real backward drag must reach the peer and the room even when a progress update is in flight.
- `rejoin-full` fills the disconnected member's seat and checks that four new tabs and a local seek cannot bypass retry backoff or write to the room. Freeing the seat must restore the original identity, the latest position and control in both directions.
- `worker`, `exit`, `offline`, `tab-reload` and `tab-close` exercise both worker wake paths, same-profile relaunch, v6 reconnect timing and tab recovery.
- `membership`, `concurrent` and `superseded` cover ownership changes, switching rooms with an old playback frame in flight, competing controls and new state overtaking a pending tab open.
- `restart` and `memory-restart` restart real processes. Only Redis recovery earns coverage. `resync` and `reaper` reject the first targeted publish in isolated server processes.

Each profile has its own loopback relay for HTTP probes and WebSockets. The fixture dispatches buffering events. The stale-state test defers the return of Chrome's real tab creation. Inspect `server.json` (message types use slashes), `playback.json` and `evidence.json` under the run's artifact directory.

## M4 admin console and announcements

Use the M2 Chromium and Linux/WSL setup; `announcement-clients` also needs FFmpeg with VP8 and Opus. The command builds protocol and admin-ui first, then collects evidence from the real built admin console and real extensions. No online Bilibili, admin account or Redis is required.

```bash
npm run test:e2e:browser:admin
npm run test:e2e:browser:admin -- --scenario admin-auth
npm run test:e2e:browser:admin -- --scenario admin-announcement
```

The full suite runs 14 scenarios sequentially and verifies 147 operation keys for F040–F045 against the requirement catalog. A selected run validates only its own evidence, then the union is compared with the catalog. `admin-*` scenarios use an isolated admin browser and in-memory administrator configuration. Passwords, sessions and tokens are generated and compared only inside the test process; sensitive scenarios disable raw trace/HAR/network bodies, record booleans such as `sameBearer=true`, and mask screenshots at capture time.

| Scenario                                                       | Coverage                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `admin-auth`                                                   | Login failure and success, session expiry, logout, and reload recovery with an existing token: the first `/api/admin/me` returns 503, the error page's Retry button is clicked once, and the new request carries the same bearer without another login                                                                                                                               |
| `admin-navigation`                                             | Click each of the six real sidebar items and verify path, header title, unique selected item and target page content independently                                                                                                                                                                                                                                                   |
| `admin-pages`                                                  | overview, config and announcement load, manual refresh and error retry, plus the overview auto-refresh switch; overview verifies both overview and readyz queries                                                                                                                                                                                                                    |
| `admin-rooms`                                                  | Room list load/refresh/error retry/auto-refresh switch (detail drawer stays open and both list and detail queries are verified), keyword/status/include-expired filters, all three sort fields in both directions (query parameters, sort indicator and distinguishable row order), pagination and page size, selection and clearing, detail open/close                              |
| `admin-events`                                                 | Runtime event load/refresh/error retry/auto-refresh switch, eight filters, pagination and page size, event detail JSON open/close                                                                                                                                                                                                                                                    |
| `admin-audit`                                                  | Audit log load/refresh/error retry/auto-refresh switch, six filters, pagination and page size, request JSON open/close                                                                                                                                                                                                                                                               |
| `admin-role-viewer`, `admin-role-operator`, `admin-role-admin` | Each role starts its own admin server: viewer sees no write entry and a direct write API call is rejected with 403; operator and admin each prove write entries are visible and drive a governance action through the real UI                                                                                                                                                        |
| `admin-governance-single`                                      | Close room, expire early, clear shared video, kick member, disconnect session and batch close/batch expire: confirmation, reason, success, partial failure and result dialog close; typed reasons are checked against the server audit log                                                                                                                                           |
| `admin-governance-cancel`                                      | Seven single/batch cancels click the real Cancel button, reopen to verify form and submit state reset, and hold a stability window proving no governance request and no room or real extension client state change                                                                                                                                                                   |
| `admin-governance-clients`                                     | Real extensions observe governance: close room, clear video, kick member, disconnect session (clear room, stop reconnect, dedicated error), batch close, and expire/batch expire where the offline client reconnects and observes the room no longer exists                                                                                                                          |
| `admin-announcement`                                           | The announcement page's fixed polling sees another admin session's change; publish/replace/withdraw confirm, reason, success and cancel; info/warning, with/without schedule; four rejection rules and their no-write stability window                                                                                                                                               |
| `announcement-clients`                                         | Two independent extensions plus a third late joiner verify info/warning (popup and badge; warning page banner follows real fullscreen), replace, withdraw, expiry and late join; dismiss from popup and from the page separately, checking other entries of the same client hide, the same ID stays hidden after rejoining, another client is unaffected and a new ID is shown again |

Admin-side fixed polling keeps the production 15-second interval. Announcement delivery scenarios shorten only the server's broadcast poll interval so the same production path is observable deterministically. `admin-governance-cancel`, `admin-governance-clients` and `announcement-clients` run real extension members through a loopback proxy; Node fixture clients only establish rooms, members and messages and never substitute for extension UI evidence. Inspect `admin.json`, `evidence.json`, `metadata.json` and masked screenshots under `.tmp/e2e-artifacts/<runId>/`; the server event list never stores raw payloads.

Announcement tests hold an old query until a refresh, replacement or withdrawal completes. They wait for that exact response and verify the newer state throughout a stability window. Warning text must remain visible on fullscreen entry and exit. Each extension context has its own masked screenshot, including `member3-page-masked.png` for the late joiner.

In `server.json`, `collection.status` reports `complete`, `partial` or `failed`. Incomplete reports include a page number and a sanitized reason. Only a complete report with an empty event list establishes that there were no events.

## M5 full browser check

Follow [browser setup](#browser-setup), then choose one [Redis mode](#redis-modes) at the repository root. The examples use Bash. Set the example variable `TEST_REDIS_URL` to a dedicated instance for external mode. The runner reads only `REDIS_URL`. The assignment below applies to this command alone.

```bash
# Managed mode ignores any inherited Redis address
env -u REDIS_URL npm run test:e2e:browser

# External mode requires a test address
REDIS_URL="${TEST_REDIS_URL:?}" npm run test:e2e:browser
```

The full browser command takes no filters. Once both smoke scenarios pass within budget, pages, resilience and admin run in parallel in separate processes. Each domain runs its scenarios in order. Only resilience inherits the Redis URL. If a domain fails, the coordinator waits for the others to finish and collects their diagnostics. Use the M2–M4 domain commands for individual scenarios.

- Look in `.tmp/e2e-artifacts/<suiteId>/` for `summary.md`, `traceability.md`, `traceability.json` and one subdirectory per scenario run. The check requires 55 scenarios, 94 P0 keys and 222 P1 keys. It retains separate execution groups for repeated operations. Review the requirements §5.1 table, catalog and tests before updating the contract fingerprint in `suite-coverage.ts`.
- Open `traceability.md` in a Markdown viewer. Follow a requirement to its operation keys, policies, required assertions and categories. Each execution links to its scenario, browser version, page tags, owner and result. Scenario rows link back to the requirements. Results describe only the selected commit and suite.
- In `traceability.json`, start with `requirements[].operationKeys` and follow `operations[].groups` to the matching scenario, run, attempt and operation execution ID. The scenario carries the assertion results, evidence IDs and timestamps. `missingOperationKeys` identifies missing groups. `controlScenarioIds` lists controls separately. Stability checks rebuild the JSON and Markdown from the same verified groups.
- In the `scenarios` array of `traceability.json`, check the `redis` field for `restart`, `resync` and `reaper`. All three should match the selected mode (`managed` or `external`).
- The trace records observed page families and lists the `memory-restart` control under REQ-F033 without counting it as successful recovery. On failure, `complete: false` preserves earlier verified groups for diagnosis. Check the summary for missing diagnostics or scan failures. The job rejects scenario files if the runtime directory remains.
- The GitHub `browser-e2e` job has its own pinned Redis service, independent of `redis-integration`. Only explicitly recognized documentation changes can skip the matrix. The authoritative requirements file always runs it. The upload step rechecks the manifest, digests and sensitive data. It includes reports and metadata on success and verified diagnostics on failure. Cleanup targets only that suite after upload.
- Compare the full Actions job duration against the 10-minute target. The summary separately records active step time, CPU, peak process RSS and artifact size. The [main branch rule](https://github.com/sky1wu/Bili-SyncPlay/rules/30407005) requires `browser-e2e` from GitHub Actions. Standalone smoke or soak results cannot satisfy it. See the [cutover evidence and one-time timing exception](reference/browser-e2e-gate.zh-CN.md) (Chinese).

Browser jobs use `scripts/ensure-browser-tools.sh` to check the runner first. They refresh the APT index only when a missing tool cannot be installed using the existing lists. The full matrix needs `certutil` and GNU `time`. The feasibility job still checks for local Redis 7 and virtual display tools.

The full matrix retains the container's `redis-cli ping` health check. Before and after the matrix, the host uses the existing `ioredis` client to ping the job's dedicated Redis service and scan `bsp:e2e:*` without deleting keys. A connection error, scan failure or leftover key fails the job. Each scenario still cleans up only its own prefix.

On Ubuntu 24.04 x64, the browser jobs cache npm downloads and still run a clean install. They extract the static FFmpeg binary from a SHA-256-pinned imageio-ffmpeg wheel with `scripts/install-browser-ffmpeg.sh` to avoid downloading the full Ubuntu codec dependency tree. Update the wheel URL, digest and binary path together. Local runs continue to use FFmpeg on `PATH`.

### Hosted platform incidents

Keep the merge blocked if a required check is missing, stuck or interrupted. Confirm the PR head, check name and source. Check [GitHub Status](https://www.githubstatus.com/) and the job logs. Preserve the first attempt URL, commit, failed step and sanitized diagnostics. Distinguish platform incidents from test infrastructure and product failures. Leave unproven causes open.

After recovery, record the incident and the reason for resuming the affected check on the same commit, or push a fix to the PR. Verify the full matrix, traceability and Redis cleanup before merging. Never drop or bypass a rule or retry until green. Stability measurements retain the first result.

### Browser stability runs

Manually dispatch **Browser E2E soak** in Actions. The default is a two-round pilot. Obtain explicit maintainer confirmation before selecting 100 rounds. To pilot the workflow before it lands, a same-repository PR that changes `.github/workflows/browser-e2e-soak.yml` can include `<!-- browser-e2e:pilot -->` in its opening description. This runs two rounds on opening only. The ordinary PR check runs separately.

Each round calls `browser-e2e.yml` with its own runner and Redis service. Up to four rounds run concurrently. All scenarios run regardless of changed paths. A final read-only check rejects leftover test keys. Only the first attempt counts. Start a separate batch for a new measurement.

Read `soak.md` and `soak.json` in the `browser-soak-report` artifact. The 600-second budget uses each GitHub job's start and end timestamps, including setup, upload and cleanup. CPU and peak process RSS refer to the matrix command. Verified bytes exclude the metrics file itself. Each round rechecks the operation evidence, Redis restart, two-node cleanup, admin scenarios and the memory control. Missing jobs and missing evidence count as failures.

A pilot cannot qualify the check for branch protection. Investigate each `needs-triage` result using the linked first-attempt job and diagnostics. Record the product or infrastructure root cause. A full batch allows at most one infrastructure failure, subject to individual diagnosis and the time budget. Promotion stays manual.

## Two-browser playback under network delay

On Linux or WSL, install the project dependencies, then run `npm run bench:weak-network:setup` once from the repository root. This installs Playwright Core in `bench/node_modules` and prepares Chromium and FFmpeg. Set `FFMPEG_PATH` to use a system FFmpeg.

```bash
npm run bench:weak-network -- --scenario spike
npm run bench:weak-network -- --scenario spike --duration-seconds 70 --baseline 1fb366a
npm run bench:weak-network -- --scenario sustained --clock-step-ms 1250 --clock-step-at start
npm run bench:weak-network -- --baseline 1fb366a --output .tmp/weak-network/comparison.json
```

Each run starts two isolated Chromium profiles with the full extension, an in-memory sync server and a loopback WebSocket relay. A creates the room and shares a video with B. Requests for the video page are fulfilled locally with a generated WebM. No login or Bilibili connection is needed. Use a trusted, compatible local Git revision for the baseline. Only `extension/src` comes from that revision. Both builds use the current build scripts, protocol and server. Builds and profiles live in temporary directories, leaving `extension/dist` untouched.

All scenarios run sequentially by default with 15 seconds of injection and 8 seconds of recovery. Adjust with `--duration-seconds` and `--recovery-seconds`. The default `--link b` affects both directions on B. Other options are `a`, `a-up`, `a-down`, `b-up` and `b-down`. The relay preserves order per direction and delays application messages. A delay scenario fails if no playback traffic experiences the delay on the selected link.

| Scenario            | Behavior                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `normal`            | 20ms per direction, about 40ms round trip per client                                                                   |
| `spike` / `backlog` | Delay the first playing update each minute per affected direction by 1.4s or 5s, then release queued messages in order |
| `sustained`         | Add a steady 1.5s delay per affected direction                                                                         |
| `jitter`            | Cycle through delays of 20–1500ms per message                                                                          |
| `controls`          | On a normal link, click pause, resume, seek forward 5s and switch to 1.5× on A, then verify B responds                 |

The default report is `.tmp/weak-network/results.json`. Samples taken roughly every 200ms record signed A minus B position in `driftMs`. Summaries use absolute drift. Per-client counts and rates per minute include recovery and user actions. One action can trigger multiple `seeking` events. Rate changes count actual changes in playback speed. `recoveryMs` measures time after injection until the first two-second stretch of simultaneous playback within 450ms of each other, or `null` if none occurred. Control latencies are approximate differences between observed browser events. The fixture does not reproduce CDN buffering, decoder stalls or packet loss.

Set `--clock-step-ms` to give the test server an isolated clock. Positive values step forward, negative values step back, and zero gives a stable control. Use `--clock-step-at start`, `middle` or `recovery` to select the boundary. The host clock is untouched. Downlink traces report the wall-clock interval (`serverMs`), rate-adjusted media interval (`mediaMs`) and monotonic send interval (`relayMs`) between successive playback snapshots.

## Benchmark Baselines

Reproducible benchmark entry points live under `bench/`, covering the main high-load scenarios.

Commands:

```bash
npm run bench:single-room
npm run bench:redis-broadcast
npm run bench:reconnect-storm
npm run bench:ci-light
```

Each script prints standardized JSON to stdout and can also write to a file with `--output <path>`.

Examples:

```bash
npm run bench:single-room -- --output .tmp/bench-single.json
npm run bench:redis-broadcast -- --duration-seconds 30 --sample-watchers 12
npm run bench:reconnect-storm -- --members 500 --output .tmp/bench-reconnect.json
```

Scenario defaults:

- `bench:single-room`: one node, one room, 100 members, `playback:update` at 10 Hz for 60 seconds
- `bench:redis-broadcast`: two room nodes bridged through Redis, same load as above, owner pinned to node A and followers pinned to node B
- `bench:reconnect-storm`: one room with 500 members, then simultaneous reconnects using the previous `memberToken`
- `bench:ci-light`: CI-focused smoke baseline covering a small single-node playback run plus a small reconnect storm run

CI baseline behavior:

- `bench:ci-light` reads `bench/ci-light-baseline.json`, runs the lightweight scenarios, and writes `results.json`, `comparison.json`, and `summary.md`.
- The CI job fails only on obvious regressions: error rate above the configured limit or `P95` latency above the configured baseline multiplier.
- `.github/workflows/ci.yml` uploads the benchmark output as an artifact so PRs keep the raw numbers for inspection.

Redis behavior:

- `bench:redis-broadcast` uses `REDIS_URL` when provided.
- If `REDIS_URL` is absent and `redis-server` is available in `PATH`, the script starts an ephemeral local Redis instance automatically.
- The generated JSON is stable and diff-friendly: config, throughput, latency percentiles (`P50` / `P95` / `P99`), and error rate are always emitted in the same shape.

Result shape:

```json
{
  "schemaVersion": 1,
  "scenario": "redis-broadcast",
  "startedAt": "2026-04-22T10:00:00.000Z",
  "completedAt": "2026-04-22T10:01:00.250Z",
  "config": {},
  "metrics": {
    "throughput": {},
    "latency": {},
    "errorRatePercent": 0,
    "errors": 0
  },
  "notes": []
}
```

Notes:

- Broadcast latency is sampled from a configurable subset of watcher sockets so the load generator does not serialize on every client ack.
- Reconnect latency measures the full path from socket open to the first post-join `room:state`.

Build everything:

```bash
npm run build
```

Build the extension with a fixed Chrome extension ID:

```powershell
$env:BILI_SYNCPLAY_EXTENSION_KEY="<chrome-web-store-public-key>"
npm run build -w @bili-syncplay/extension
```

If `BILI_SYNCPLAY_EXTENSION_KEY` is set, the build writes it to `extension/dist/manifest.json` as `manifest.key`. Use the same public key as the Chrome Web Store item so locally loaded builds keep the same extension ID as the published one.

Run workspace tests. For real Chromium sessions see [end-to-end tests](#choosing-an-end-to-end-test).

```bash
npm test
```

Current test coverage in this repository includes:

- protocol client message validation
- server WebSocket validation, auth, origin filtering, and rate-limit checks
- background room-state race handling

Run workspace commands from the repository root. The explicit Redis regression uses the dedicated `TEST_REDIS_URL` described above.

```bash
npm run test -w @bili-syncplay/protocol
npm run test -w @bili-syncplay/server
REDIS_URL="${TEST_REDIS_URL:?}" npm run test:redis -w @bili-syncplay/server
npm run test -w @bili-syncplay/extension
```

Redis integration test notes:

- `npm run test -w @bili-syncplay/server` keeps Redis-specific tests optional and may skip them when `REDIS_URL` is not configured
- `npm run test:redis -w @bili-syncplay/server` is the explicit Redis regression entry point
- `npm run test:server:redis` runs the same Redis regression from the workspace root
- `REDIS_URL` is required for those explicit Redis test commands and they fail fast when it is missing

## Code Organization

The repository follows a "thin entrypoint + named modules" structure. For the runtime view — system parts, sync data flow, and controller responsibilities — see the [architecture overview](./architecture.md).

- `extension/src/background`
  - `index.ts` is assembly only
  - runtime state lives in `state-store.ts`
  - socket, room session, popup state, diagnostics, and tab coordination live in dedicated controllers
- `extension/src/content`
  - `index.ts` is assembly only
  - runtime state lives in `content-store.ts`
  - playback sync, room-state hydration, navigation, playback binding, and sharing logic live in dedicated controllers
- `extension/src/popup`
  - `index.ts` is assembly only
  - local UI state lives in `popup-store.ts`
  - template, refs, render, actions, and background port sync live in separate modules
  - initial state queries and port subscriptions wait for background initialization (including its failure state); editable controls mount only after that state arrives, so build defaults cannot be mistaken for restored settings
- `extension/src/shared`
  - shared extension helpers such as normalized video URL handling must live here instead of being redefined in feature entrypoints
- `packages/protocol/src`
  - protocol types live under `types/*`
  - guards live under `guards/*`
  - `index.ts` is the compatibility export surface
- `server/src`
  - `app.ts` is runtime assembly only
  - env parsing lives under `config/*`
  - bootstrap glue lives under `bootstrap/*`
  - admin route dispatch lives under `admin/routes/*`

Regression coverage is intentionally aligned with those boundaries and includes store/controller/helper coverage, not only end-to-end behavior checks.

## Contribution Constraints

When making follow-up changes, keep the current structure stable:

- prefer adding behavior to an existing named module over growing `index.ts`
- keep entry files focused on initialization, dependency wiring, and listener registration
- keep shared rules in one place; do not reintroduce local `normalizeUrl()` wrappers or duplicate parser logic
- if a change introduces new state, put it behind the relevant store instead of another top-level mutable variable
- if a change mixes state, IO, and business decisions in one file, split it before it becomes the new largest file in that area
- add or update targeted tests when changing a store, controller, helper, protocol guard, or server config/router boundary

Recommended pre-commit checklist:

```bash
npm run lint
npm run format:check
npm run typecheck
npm run build
npm test
```

Start the local server:

```bash
npm run dev:server
```

Default server URL:

```text
ws://localhost:8787
```

Development notes:

- `@bili-syncplay/server` depends on the built output of `@bili-syncplay/protocol`
- for a clean local setup, prefer `npm run build` instead of building `server` alone
- the extension does not keep a permanent socket by default; it connects when a room already exists in session state or when the user creates / joins a room
- reconnecting into an existing room requires the stored `joinToken`; the cached `memberToken` is sent along on automatic reconnect and is discarded only on explicit leave or an admin-initiated session teardown
- if you change protocol types or message validation, rebuild both `packages/protocol` and `server`
- the local server rejects extension connections unless `ALLOWED_ORIGINS` includes the current `chrome-extension://<extension-id>`
- you can find the unpacked extension ID on `chrome://extensions`

The extension version shown by Chrome comes from `extension/dist/manifest.json`.
During build, that manifest version is generated automatically from the root `package.json`.

## Runtime Behavior

- if the user clicks `Sync current page video` before joining a room, the extension prompts to create a room first
- if the room is already sharing a different video, the popup asks for confirmation before replacing it
- the background service worker only forwards playback updates from the currently recognized shared tab
- changing the server URL cancels outstanding connection attempts. The extension can resume the same endpoint, including a `ws` to `wss` upgrade on a different port of the same host. Changing hosts, paths, query strings or only the port, or downgrading to `ws`, clears the previous room before saving the new address.
- invalid persisted server URLs remain visible in extension state and block automatic reconnect until corrected
- supported playback pages depend on Bilibili DOM and URL patterns, so festival pages and watch-later pages may need future compatibility updates if Bilibili changes them

## State Persistence

The extension intentionally splits persistent state by lifetime:

- `chrome.storage.session`: `roomCode`, `joinToken`, `memberToken`, `memberId`, `roomState`
- `chrome.storage.local`: `displayName`, `serverUrl`

Practical consequences:

- browser restart does not restore the previous room automatically
- the custom server URL survives browser restart
- room session state and profile preferences are persisted independently, so a room-state write cannot leave `serverUrl` or `displayName` half-updated
- the popup can reconnect into the current room only while the browser session still holds both `roomCode` and `joinToken`
- `memberToken` is kept across automatic reconnects and presented on rejoin; it is cleared on explicit leave or an admin-initiated session teardown, after which the next join receives a fresh token
- if the persisted server URL becomes invalid, the extension keeps that value visible and stops auto reconnect until the URL is fixed
- closing the browser does not restore the previous room automatically on the next launch

## Troubleshooting

Common developer-facing failure cases:

- `Cannot connect to sync server.`: the extension could not reach the configured server URL, or the HTTP health probe derived from that URL failed.
- repeated server logs with `origin_not_allowed`: `ALLOWED_ORIGINS` does not include the current `chrome-extension://<extension-id>`
- `Room not found.`: the requested room code does not exist on the current server instance.
- `Room not found.` after a restart can also mean the room expired during the empty-room retention window.
- `Join token is invalid.`: the invite string is wrong, stale, or from another room.
- `Member token is invalid.`: the current session lost its room binding, the server restarted, or the client must rejoin to obtain a fresh token.
- `Too many requests.`: a room action or sync message hit the configured rate limit.
- handshake rejected with `403`: the request `Origin` is not in `ALLOWED_ORIGINS`, or `Origin` is missing while `ALLOW_MISSING_ORIGIN_IN_DEV` is disabled.
- connection-level IP limits appear ineffective: verify whether the reverse proxy socket IP is included in `TRUSTED_PROXY_ADDRESSES`; by default the server uses the real socket address only.
- `Please open a Bilibili video page first.`: the active tab URL does not match the extension content-script targets.
- `Current page does not have a playable video.`: the content script loaded, but the page did not expose a usable video payload.
- `Cannot access the current page.`: Chrome could not deliver the message to the content script, often because the page was not reloaded after loading the unpacked extension or the tab is on an unsupported URL.

Useful checks:

```bash
# Server health check
curl http://127.0.0.1:8787/

# Server tests
npm run test -w @bili-syncplay/server

# Set TEST_REDIS_URL to a dedicated Redis test instance before these checks
REDIS_URL="${TEST_REDIS_URL:?}" npm run test:redis -w @bili-syncplay/server

# Full multi-node regression
REDIS_URL="${TEST_REDIS_URL:?}" npx tsx --test server/test/multi-node-*.test.ts

# Protocol tests
npm run test -w @bili-syncplay/protocol

# Extension tests
npm run test -w @bili-syncplay/extension
```

Chrome-side debugging tips:

- check the extension service worker logs from `chrome://extensions`
- copy the unpacked extension ID from `chrome://extensions` and use it in `ALLOWED_ORIGINS`
- reload the unpacked extension after rebuilding `extension/dist`
- reload open Bilibili tabs after the extension is reloaded so content scripts are injected again

## Build a Release Package

On a release branch, choose a three-part version `X.Y.Z` valid for npm and both browser targets. Each component is an integer from 0 to 65535, with no leading zeros. The version cannot be `0.0.0` or include a suffix such as `-rc.1`. Invalid input stops before any files change. Packaging also checks that the root package, extension package and built manifest agree before replacing any archive.

Substitute the chosen version for `X.Y.Z` and update the workspace.

```bash
npm run release:version -- X.Y.Z
```

This command updates:

- the root `package.json`
- `packages/protocol/package.json`
- `packages/admin-ui/package.json`
- `server/package.json`
- `extension/package.json`
- `extension/public/manifest.json`
- `package-lock.json`

The script formats the package manifests and extension manifest with Prettier. npm updates the lockfile. Run the usual pre-commit checks.

Build the extension release packages:

```bash
npm run build:release          # Chrome/Edge + Firefox
npm run build:release:chrome   # Chrome/Edge zip only
npm run build:release:firefox  # Firefox zip + xpi only
```

Output:

```text
release/bili-syncplay-extension-v<version>-chrome.zip
release/bili-syncplay-extension-v<version>-firefox.zip
release/bili-syncplay-extension-v<version>-firefox.xpi
```

The Firefox `.xpi` and ZIP contain identical, unsigned bytes. The GitHub Release workflow does not sign them. For [temporary testing](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/), open `about:debugging#/runtime/this-firefox` and load `extension/dist-firefox/manifest.json`. Firefox removes the temporary extension on restart.

For persistent installation in Firefox Release or Beta, [obtain Mozilla's signature](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/) through addons.mozilla.org and distribute the signed build. This also applies to self-distribution.

## Automated GitHub Release

See [store submission and off-peak systemd deployment](./operations/release-automation.md) for post-release delivery, credentials, verification and recovery.

Two GitHub Actions workflows trigger on `v*` tags:

- `release.yml` builds both browser targets and creates a GitHub Release with the Chrome/Edge zip and the Firefox zip + xpi attached
- `docker-release.yml` builds the server container image and pushes it to GHCR (`ghcr.io/sky1wu/bili-syncplay-server`); it also pushes to Docker Hub when the `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` repository secrets are configured, and skips that push otherwise without failing the release

Merge the version change through a pull request and wait for CI on the merged commit. Replace `MERGED_SHA` with that commit and `X.Y.Z` with its verified package version. Push only the matching tag.

```bash
git fetch origin main
git show MERGED_SHA:package.json
git tag vX.Y.Z MERGED_SHA
git push origin refs/tags/vX.Y.Z
```
