# Store submission and off-peak deployment

[English](./release-automation.md) | [简体中文](./release-automation.zh-CN.md)

[Stable releases](../development.md#automated-github-release) trigger independent delivery paths. The three stores receive updates in parallel, subject to their own reviews. The server switches during a low-traffic window. A new extension connected to an old server can only report that a share was sent.

Both workflows select the latest published, non-prerelease GitHub release from this repository. A stable `vX.Y.Z` tag must point into the history of `main`. Automatic store runs also check the triggering commit. Delivery scripts come from the default branch. Restrict each GitHub Environment to the `main` branch. Keep host names, live traffic and credentials out of source control, PRs and public logs.

## Store access

Under **Settings → Environments**, add an **environment secret** named `STORE_AUTH` to each applicable environment. Use a single JSON object, replacing the sample values. Do not create a repository-wide secret with this name.

| Environment     | JSON shape                                                                 | Setup                                                                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store-chrome`  | `{"publisherId":"…","clientId":"…","clientSecret":"…","refreshToken":"…"}` | Enable [Chrome Web Store API v2](https://developer.chrome.com/docs/webstore/using-api/) and grant the `https://www.googleapis.com/auth/chromewebstore` scope. Supply the publisher ID. The script checks the extension identity. |
| `store-edge`    | `{"productId":"…","clientId":"…","apiKey":"…"}`                            | Enable v1.1 in [Partner Center](https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/using-addons-api). Use the product GUID and API credentials. The public extension ID cannot replace the product GUID.     |
| `store-firefox` | `{"issuer":"…","secret":"…"}`                                              | Obtain [AMO API credentials](https://addons.mozilla.org/developers/addon/api/key/). The listing must use the extension's Gecko ID. Complete initial listing metadata and authorization in the developer portal.                  |

These workflows update existing listings. On an automatic run an unconfigured store skips independently, while partially configured credentials fail validation. Each store has its own concurrency group. Avoid editing a store draft manually during submission.

### Troubleshooting authorization

In **Actions → Submit browser stores → Run workflow**, choose `main`, the latest stable tag, the store and `check`. This job has read-only repository access and uses that store’s environment secret. It checks field formats, whitespace, extra quotes and common mix-ups without uploading a package or creating a receipt. Chrome checks token exchange independently with `curl` and reads the item status. This provides a cross-check against the Python submission client. Credentials go through standard input and stay out of command-line arguments and logs. Edge and Firefox checks only validate the format, leaving authorization unconfirmed. Use `verify` to test the packages without credentials.

- After a Chrome upload, `check` also reports whether a published or in-review revision matches the selected version. The API may omit draft details. For a submission error review the developer dashboard, including required account actions and public access to the homepage and privacy policy. Check the current revision before retrying a draft.
- For Chrome `refresh grant rejected`, check whether the refresh token expired, was revoked or belongs to another OAuth client. Reauthorize with the same client and update `refreshToken`. For `OAuth client rejected`, check the `clientId` and `clientSecret` pair.
- For Edge `client ID rejected` or `API key rejected`, match the API client ID to an active key from the same Partner Center account. Enter just the key in `apiKey`. The workflow adds the `ApiKey` prefix. For product errors check the product GUID in that account.
- The workflow prints only predefined categories. An HTTP status alone cannot identify the invalid field. Check the submission in the store dashboard before retrying only that store.

### Verification and recovery

- [Submit browser stores](../../.github/workflows/stores.yml) listens for successful tag pushes handled by `Release Extension`. It uses [workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run) so publishing with the repository token does not require a subsequent release event.
- Select **Actions → Submit browser stores → Run workflow**, branch `main`, the latest stable tag, and one store or `all`. The default `verify` mode uses `store-verification` without store secrets or vendor writes. It verifies the GitHub asset digest, version and extension identity, then prepares the upload and review source. Adding a secret later does not submit earlier builds.
- Select `submit` to send the verified version. Chrome uploads the published ZIP and submits for review. Edge removes only the Chrome manifest `key`, then checks the upload and submission operations separately. Firefox sends a `listed` update to [AMO](https://mozilla.github.io/addons-server/topics/api/addons.html), including a source ZIP from the same commit and `BUILD-FIREFOX.md` for [reproducible review](https://extensionworkshop.com/documentation/publish/source-code-submission/).
- A GitHub Deployment in `store-receipts` records the attempt per commit and store before the first vendor write. Success means accepted for submission or already submitted. Check the store dashboard for approval and availability. If a request times out or the runner or receipt write fails, check the dashboard first. Only use `retry` for a single store after confirming another submission is needed. A successful receipt always suppresses duplicates.
- Each store uses a separate environment. Rotate credentials by replacing its `STORE_AUTH` secret. The workflows do not print vendor response bodies.

## Single-node systemd setup

[Off-peak systemd deployment](../../.github/workflows/off-peak.yml) targets one existing unprivileged room service on Ubuntu. Install Python 3.10+, Node.js 22.22+, npm, Git, OpenSSH, sudo and systemd. The host needs loopback access to health endpoints and metrics, plus outbound access to GitHub and the public npm registry. Configure Redis first if rooms must survive restarts.

1. Generate a dedicated Ed25519 key pair on a trusted device. Give the host only the public key. Verify its Ed25519 host key through a trusted channel. Never reuse a personal SSH key or trust a key scanned during the job.
2. Prepare a private policy on the host. The sample below uses illustrative values. Choose a low percentile from 1 to 25, or retain the legacy fixed `max_connections` setting. Use exactly one. `metrics_port` defaults to `port`. Leave scheduling disabled if no safe window exists.

```json
{
  "unit": "bili-syncplay-example.service",
  "port": 8787,
  "minimum_tag": "v1.4.0",
  "policy": {
    "timezone": "Asia/Shanghai",
    "start": "08:00",
    "end": "10:00",
    "low_percentile": 5
  }
}
```

3. From a reviewed copy of `scripts/delivery` on the host, run `sudo bash install.sh /path/to/policy.json /path/to/trigger.pub`. The installer checks the live service and gauge before creating the restricted SSH user `bsp-trigger` and non-login build user `bsp-build`. It does not restart the application. The policy lives in `/etc/bsp-delivery.json`. Reinstall reviewed updates to the host code in `/usr/local/libexec/bsp-delivery`.
4. In the `main`-only environment `server-production`, set `BSP_SSH_HOST`, `BSP_SSH_PRIVATE_KEY` and `BSP_SSH_HOST_KEY` (algorithm `ssh-ed25519` and key material). Add `BSP_SSH_PORT` for a nonstandard port. Keep administrator SSH keys, Redis credentials and metrics tokens off the runner.
5. Manually run `probe`, then `stage`. Once these pass, enable the repository Actions variable `BSP_AUTO_DEPLOY=true`. Removing the variable pauses future schedules. Check the host for work already in progress.

### Operation and recovery

- Actions schedules requests at 03, 18, 33 and 48 minutes past 08 and 09 in `Asia/Shanghai`. Scheduling can be delayed or skipped. The host rechecks the actual time, supports windows across midnight and reserves seven minutes for recovery. Keep the workflow schedule and host policy aligned.
- With `low_percentile`, the installer enables `bsp-traffic.timer`. Every five minutes it runs a local probe with access limited to loopback. It cannot initiate a deployment. The host stores a slot number and connection count per sample in `/opt/bsp-releases/<unit>.traffic.json` (root only). Reinstalling with a fixed limit disables sampling.
- Use the previous 12 hours of completed slots. At least 130 of 144 must be present, including the most recently completed one. If history is incomplete, check `systemctl status bsp-traffic.timer` and `journalctl -u bsp-traffic.service`. There is no fallback to a guessed limit. A new installation needs about 11 hours to collect history.
- For the example above, sort the counts and take the lower of the fifth percentile and half the 90th percentile, rounded down. Percentiles use nearest rank. This lets the threshold follow traffic growth while avoiding a switch during sustained high load. Recheck after staging and before switching. The threshold can only decrease during one attempt.
- `probe` checks release identity, process, health and live metrics. `stage` prepares a verified release under `/opt/bsp-releases` without changing the active service. The build account cannot access the trigger key. Same-version releases and downgrades are skipped.
- Both scheduled and manual `deploy` require the time and load checks. The probe runs as the service user. It loads the active build’s configuration module with the process working directory and environment, including JSON settings and environment overrides. Only the loopback metrics request uses the credential. After staging, it takes two `bili_syncplay_connections` readings 60 seconds apart on the same process. Both must be within the limit. Missing data, malformed readings or a process change stop the operation. Busy or late jobs defer to the next opportunity.
- Switching replaces only the managed `90-bsp-release.conf` drop-in, retaining the working directory, environment and service identity. A single-node restart disconnects clients. The host checks the new PID, version, `/healthz` and `/readyz`. A failed switch restores and verifies the previous entrypoint. The operation runs in a separate systemd unit. If SSH drops, check `journalctl -u bsp-delivery` before retrying.
- `/opt/bsp-releases/switch-pending.json` blocks further switches. Examine the journal, live unit and drop-in. Restore the saved `previous` contents, or remove the managed drop-in if the value is `null`. Reload systemd and restart the service if necessary. Archive the interlock only after confirming the previous version, readiness and application behavior. Retain the active and rollback versions as well as the original working directory and configuration.

After `npm run build`, run `python3 -B -m unittest discover -s scripts/delivery -p 'test_*.py'` locally for the simulated APIs, rollout checks and recovery tests. They do not contact the stores or production.
