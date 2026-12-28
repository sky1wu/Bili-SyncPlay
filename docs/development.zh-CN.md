# 开发指南

[English](./development.md) | [简体中文](./development.zh-CN.md)

Bili-SyncPlay 开发者参考：本地命令、依赖审计门禁、基准压测、代码组织约定、贡献约束、运行时行为、状态持久化、故障排查与发布打包。项目概览与快速开始见 [README](../README.zh-CN.md)。

## 本地开发

安装依赖：

```bash
npm install
```

在本地运行仓库级检查前，请先执行 `npm install` 安装依赖；CI 中则统一使用 `npm ci` 基于锁文件做干净安装，然后再执行同一套检查。

推荐直接使用根工作区命令：

```bash
npm run lint
npm run format:check
npm run typecheck
npm run build
npm test
```

常用命令说明：

- `npm run lint`：执行全仓 ESLint 检查
- `npm run lint:fix`：执行可安全应用的 ESLint 自动修复
- `npm run format`：用 Prettier 重写格式
- `npm run format:check`：只检查格式，不改文件
- `npm run typecheck` 检查 protocol、server、extension、admin-ui 和 e2e 的源码与测试。扩展测试项目也会按弹窗消息类型检查弱网基准驱动的分享请求。
- `npm run build`：依次构建 protocol、server、extension 和 admin-ui。
- `npm test`：执行审计门禁与脚本测试，以及各工作区的测试。实际浏览器场景见[端到端测试](#选择端到端测试)。
- `npm run audit`：执行依赖审计门禁；未进入白名单的 `high` 或 `critical` 漏洞会导致失败
- `npm run test:audit-gate`：执行依赖审计门禁的单元测试
- `npm run test:server:redis`：服务端 Redis 回归。先运行 `npm run build -w @bili-syncplay/protocol`，提供专用测试实例的 `REDIS_URL`。

开发约定：

- 保持入口文件轻量化，并且让共享规则维持单一来源。
- 本地检查前先执行 `npm install` 安装依赖；CI 中统一先执行 `npm ci`，再跑同一套校验流程。
- 提交前执行 `npm run lint`、`npm run format:check`、`npm run typecheck`、`npm run build`、`npm test`。
- 完整贡献约束见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 依赖审计门禁

CI 会在 `npm ci` 后执行 `npm run audit`。该门禁会运行 `npm audit --json --audit-level=high`，只要发现未被 [`audit-allowlist.json`](../audit-allowlist.json) 中有效条目覆盖的 `high` 或 `critical` 漏洞，就会失败。

当出现 high 级别审计结果时：

1. 优先升级或替换存在漏洞的依赖，并提交对应 lockfile 变更。
2. 如果暂时没有可用修复且风险已经评估，可以使用 audit gate 输出的 ID 添加短期白名单条目：

```json
{
  "id": "npm:<package>:<advisory-source>",
  "expires": "YYYY-MM-DD",
  "reason": "为什么可以短期接受，以及后续如何移除"
}
```

3. 过期时间应尽量短。过期、格式错误或缺少过期时间的条目都会自动让门禁失败。
4. 修复或移除漏洞依赖时，应在同一变更中删除对应白名单条目。

## 选择端到端测试

Windows 专机接入前请阅读[隔离要求与离线预检](operations/windows-browser-runner.zh-CN.md)。预检通过只说明本地检查项达标，实机和真实站点结果另行验收。

以下命令从仓库根目录运行。使用 Node.js 22.22 或更高版本，在干净副本中先执行 `npm ci`。根命令会构建所需的协议包，管理端测试还会构建管理界面。

| 要验证的内容   | 根命令                                | 范围                                                                                            |
| -------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 服务端协议     | `npm run test:e2e`                    | Node WebSocket 客户端与单节点内存服务，覆盖建房、加入、分享、播放更新和离房。无需浏览器或 Redis |
| 扩展快速回归   | `npm run test:e2e:browser:smoke`      | 两个隔离的 Chromium 客户端，运行 `journey` 和 `late-join`。无需 Redis                           |
| 浏览器完整门禁 | `npm run test:e2e:browser`            | 55 个场景，包含冒烟、页面、播放与故障恢复和管理端。必须使用 Redis                               |
| 弹窗和页面     | `npm run test:e2e:browser:pages`      | 15 个场景，使用本地页面夹具，无需 Redis                                                         |
| 播放和故障恢复 | `npm run test:e2e:browser:resilience` | 24 个场景，完整运行需要 Redis                                                                   |
| 管理端与公告   | `npm run test:e2e:browser:admin`      | 14 个场景，使用本地管理端和扩展，无需 Redis                                                     |
| 验证测试环境   | `npm run test:e2e:infra`              | 检查构建、浏览器、证书、Redis 探针和诊断链路                                                    |

`npm test` 包含服务端测试和浏览器测试框架的自测。它不会运行完整浏览器矩阵。冒烟、分域和单场景结果也不能代替完整门禁。旧的 `test:e2e:smoke:plan` 只打印计划，已移除。

### Windows 本机浏览器检查

在 Windows x64 上准备可信、干净的本地 Git 副本，避免与 WSL 共用依赖。仓库路径不能包含逗号。需要 Node.js 22.22+、Git、Windows PowerShell 5.1、CIM 和所选稳定版浏览器。可在任意目录执行，将示例路径换成副本根目录。

| 浏览器         | 默认安装路径                                                   | 本轮报告           |
| -------------- | -------------------------------------------------------------- | ------------------ |
| Google Chrome  | `C:\Program Files\Google\Chrome\Application\chrome.exe`        | `chrome-local.zip` |
| Microsoft Edge | `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe` | `edge-local.zip`   |

```powershell
$repo = 'C:\work\Bili-SyncPlay'
npm.cmd --prefix $repo ci
npm.cmd --prefix $repo run test:e2e:windows:chrome
npm.cmd --prefix $repo run test:e2e:windows:edge
```

- 使用无凭据的本地终端。入口检测到 `CI` 或 `GITHUB_`、`RUNNER_`、`ACTIONS_` 前缀的环境变量会拒绝运行。该检查仅防误用。禁止接入 Actions 或执行外部 PR，专机接入仍需[单独验收](operations/windows-browser-runner.zh-CN.md)。
- 两条命令分别从当前提交隔离构建扩展，在全新临时配置中检查后台 worker、标签页中的 `popup.html` 及其独占回环地址、模拟视频页的页面桥和分享按钮。媒体保持静音且不加载。
- Chrome 仅在本轮无头进程启用 `--enable-unsafe-extension-debugging`，通过启动管道调用 [Extensions.loadUnpacked](https://github.com/ChromeDevTools/devtools-protocol/blob/master/pdl/domains/Extensions.pdl)，核对启用状态、加载目录和后台扩展 ID。Edge 使用 `--load-extension`。双端测试还会使用临时回环调试端口观察弹窗和播放广播。禁止对日用配置开启这些调试选项。加载失败时直接报错，不切换到其他浏览器。
- 仅接受命令退出 0 且本轮 `.tmp/e2e-artifacts/<runId>/` 对应压缩包中 `metadata.json` 的 `ok` 为真。核对产品、版本、加载方式、提交和扩展 SHA-256。只打包校验通过的文件。运行失败查 `steps.json`，清理或扫描失败时可能没有压缩包。不要上传工作目录、原始日志或其他运行的报告。

从仓库根执行 `node --import tsx --test packages/e2e/test/windows-chrome.manual.ts` 先验证 Chrome 正常加载，再验证拒绝无清单目录后清理临时配置。使用 `windows-edge.manual.ts` 验证 Edge 页面崩溃、浏览器提前退出和慢速关闭。默认 `npm test` 不启动实机浏览器。

#### Chrome 和 Edge 双端同步

当前终端的 `PATH` 还需有支持 `testsrc2`、`sine`、VP8 和 Opus 的 FFmpeg。无需 Redis 或系统证书变更。

```powershell
npm.cmd --prefix $repo run test:e2e:windows:chrome:sync
npm.cmd --prefix $repo run test:e2e:windows:edge:sync
```

每条命令用同一浏览器的两个独立临时配置加载同一份隔离构建，通过真实工具栏弹窗连接本轮回环 WebSocket 服务。房主创建房间，成员使用加入按钮入房，房主分享模拟视频，随后播放、快进 5 秒、切换至 1.5 倍速、暂停，最后成员离房。邀请串取自本轮弹窗的状态响应，只在内存中交接。该场景不读写系统剪贴板，复制按钮仍由 Chromium 场景验证。

分别核对两个浏览器的报告。

- `metadata.json` 的场景应为 `windows-chrome-sync` 或 `windows-edge-sync`，范围为 `manual-dual-client-sync`。
- `playback.json` 的 `observations.beforePlay` 逐端记录首播前静音、暂停、无用户激活及零次夹具播放调用。检查 `samples`、`frames` 和四项控制的广播记录。
- `evidence.json` 中 8 项操作均须通过。四项播放控制各自要求双端连续稳定至少 650 毫秒，并匹配房主发出的更新和成员收到的快照。真实 B 站、Firefox 和受保护 Runner 需分别验收。

#### WSL 服务端与 Windows 浏览器跨时钟验证

沿用上述本机双端环境。在 Windows 本地副本中运行，要求 WSL 的 `Ubuntu` 发行版可读取该副本、支持回环转发并能运行 Node.js 22.22+。若非交互 Bash 的 `PATH` 中没有 Node.js，启动器会尝试用户目录下的 nvm 和已安装的 Node.js 22。不要在发行版内运行 Windows 入口。

先将 `$browser` 设为 `chrome`，再设为 `edge`，各执行以下三轮。每轮单独核对输出，第二轮预期退出 1。

```powershell
$browser = 'chrome'
npm.cmd --prefix $repo run test:e2e:windows:clock -- $browser
npm.cmd --prefix $repo run test:e2e:windows:clock -- $browser --legacy
npm.cmd --prefix $repo run test:e2e:windows:clock -- $browser
```

- 每轮重新构建协议和服务端，从 WSL 加载同一副本的 `server/dist/app.js`，启动独立内存服务、房间和浏览器配置。只注入测试服务的逻辑时钟。双方各取两次固定 +5 秒的校时样本后，用 30 秒把偏移线性降至零。两个系统的时钟保持不变。
- `--legacy` 在本轮临时源码副本中备份并替换位置补偿，构建后还原。仅用于验证旧算法持续过度外推时测试确实会失败。不要把任意非零退出视为有效对照。
- 检查三个独立压缩包中的 `metadata.json` 和 `steps.json`。首尾两轮必须退出 0、`ok=true`、`clockVerdict=converged`。中间一轮须为 `wsl-clock-legacy`、`ok=false`、`failureKind=assertion`、`clockVerdict=sustained-overprediction`，且 `clock-evidence`、`checkout-after` 通过，`clock-convergence` 失败。启动、校时、采样、清理或打包故障均不算有效对照。
- `playback.json` 保存逐端 `pongs`、版本帧、成员端实际补偿时长、双播放器采样及 `observations.windows`。每个滞后窗口都必须有房主更新、成员快照和至少 650 毫秒的连续采样。判定使用同一时钟上的时长、诊断偏移和播放器位置差。负向对照要求每个窗口的补偿时长和成员最小超前量都超过 450 毫秒。

#### Firefox 双端同步

**仅在可信、隔离的 Windows x64 测试环境手动运行。** Firefox 158 的普通 WebDriver 和 BiDi 拒绝导航到 `moz-extension:`。命令需要显式传入 [geckodriver 的浏览器界面权限](https://source.firefox.dev/docs/testing/geckodriver/Flags.html#allow-system-access)。这会授予驱动与 Firefox 父进程相同的系统访问权限。临时配置和回环监听无法隔离该权限。请勿用于日常配置、外部 PR、共享主机或带凭据的任务。默认测试和 Actions 不启动该驱动。

- 按上节准备干净的本地副本、Node.js 和 FFmpeg。使用 `C:\Program Files\Mozilla Firefox\firefox.exe` 和 [geckodriver 0.37.1 win64](https://github.com/mozilla/geckodriver/releases/tag/v0.37.1)。解压到受信工具目录，入口核对可执行文件的 SHA-256。
- WSL Ubuntu 提供 OpenSSL 和 `libnss3-tools` 的 `/usr/bin/certutil`。若使用其他受信安装位置，设置 `E2E_WSL_CERTUTIL` 为 WSL 内该工具的绝对路径。不要使用 Windows 自带的同名程序。

```powershell
$env:E2E_GECKODRIVER = 'C:\tools\geckodriver.exe'
npm.cmd --prefix $repo run test:e2e:windows:firefox -- --allow-system-access
```

每轮把当前提交的 Firefox 构建打包为临时 XPI，打开两个新配置，检查事件页、随机 UUID 和精确的 Origin 白名单。测试 CA 仅导入这两个配置的 NSS 库。两个回环代理分别处理视频和 API 夹具，BiDi 核验每个目标响应的本轮标记。保留证书校验，禁止公网回退。系统 hosts 和信任库无需修改。

测试使用 `popup.html` 标签页建房和入房，通过视频页的扩展按钮分享，验证 `ws://localhost`、首播前静音与无预热、播放、快进、1.5 倍速、暂停和离房。该路径未验证 Firefox 工具栏弹窗或真实站点。

要求退出 0，且本轮 `.tmp/e2e-artifacts/<runId>/firefox-local.zip` 的 `metadata.json` 记录 `windows-firefox-sync`、`ok=true`、两个不同的扩展 Origin 和 XPI 摘要。核对 `evidence.json` 的 8 项操作及 `playback.json` 的双端采样。诊断仅保存视频区域截图、事件页和驱动事件标签、命令路径模板、控制台类型、服务端事件等脱敏信息。没有 Playwright trace、原始 HAR、请求头、响应正文或完整控制台文本。

### 真实 Bilibili 公开页面巡检

**这条命令会访问线上站点。** 仅在可信、干净、无凭据的 Windows x64 本地副本中手动运行，使用默认位置的稳定版 Chrome。先按[本机浏览器检查](#windows-本机浏览器检查)安装依赖。入口不接受额外参数或登录配置，不参与 PR 检查。

```powershell
npm.cmd --prefix $repo run test:e2e:windows:live
```

每轮按[固定目标](../packages/e2e/src/live-policy.ts)依次访问普通视频、活动页、番剧，每类只导航一次，相邻页面之间至少间隔 15 秒。活动页排在番剧前，避免番剧登录拦截导致活动页未执行。每页单独创建未登录配置和本地内存服务。先判断站点和媒体能否使用，再检查页面桥、分享按钮和视频身份。通过扩展弹窗页面建房，使用注入的按钮只向本机房间分享，并核对播放、快进、1.5 倍速和暂停的本地回传。活动页需用实际播放器确认 BVID 和 CID。

遇到验证码、风控或登录拦截立即停止，不重试、不处理验证。查看终端摘要的 `results`、`notRun` 和各轮 `.tmp/e2e-artifacts/<runId>/chrome-live-local.zip` 中的 `metadata.json`、`steps.json`。不保存页面截图、正文、网络头或原始日志。

`metadata.json` 的 `accessSignals` 只记录固定类别。只有播放器可用、未被遮挡且没有强制登录信号时，角落提示才记作 `login-hint` 并继续。明确要求登录、模态框、遮罩、登录控件获得焦点或无法确认播放器可用时分别记作 `login-required`、`login-modal`、`login-overlay`、`login-focus` 或 `login-no-player`，并停止巡检。检查不会关闭或操作登录浮层。服务端记录 `video_shared` 仅说明分享已送达，不能代替后续播放检查。

排查外部阻塞时，对照同一份 `metadata.json` 中的两组信息。

- `navigation` 按顺序记录导航期间主文档的响应状态码、路由类别和是否来自 HTTP 重定向。单条 `target` 404 表示目标直接返回 404。若先出现 302，随后出现 `redirected=true` 的 404，则检查跳转后的类别，例如 `other-path` 或 `other-origin`。`changed-query` 仅表示查询参数变化。报告不保存跳转地址和参数值。
- `overlayReasons` 细分 `login-overlay`。检查依次判断登录面板与视频重叠（`panel-overlap`）、视频或其祖先设有 `inert`（`player-inert`）、视频中心未命中元素（`no-center-hit`）、命中播放器外部元素（`outside-player`）或内部未知层（`unknown-player-layer`）。每次检查只记录首个匹配原因。这些信号不能单独证明视频要求登录。

| 退出码 | 判定                                                                                  |
| ------ | ------------------------------------------------------------------------------------- |
| 0      | 三页全部 `passed`                                                                     |
| 2      | 存在 `external-blocked`，没有产品失败。未执行页面不算通过                             |
| 1      | 存在 `product-failed`，或启动、清理、报告等基础设施出错。基础设施错误不能给出站点结论 |

公开页面可能改版、下架或限制地区。保留首次结果，核对阻塞原因后再决定是否调整目标。登录场景、定时告警和发布门禁另行接入。仅验证适配器时，在准备好 Chromium 和 FFmpeg 的 WSL 副本根目录运行 `npm run build -w @bili-syncplay/protocol` 和 `node --import tsx --test packages/e2e/test/live.manual.ts`。这组测试拦截外部请求，只使用本地夹具。

### 浏览器准备

在 Linux 或 WSL 中安装 OpenSSL、NSS 的 `certutil`（Ubuntu 包 `libnss3-tools`）和支持 VP8、Opus 的 FFmpeg。在 `npm ci` 后安装与锁文件匹配的 Chromium。

```bash
node node_modules/playwright-core/cli.js install --no-shell chromium
```

### Redis 模式

- **默认受管模式（managed）**。不设置 `REDIS_URL`。使用 Redis 7.x 的 `redis-server` 和 `redis-cli`（Ubuntu 包 `redis-server` 和 `redis-tools`）。每个需要 Redis 的场景在本机回环地址的随机端口启动临时进程，关闭 RDB 和 AOF，结束后回收进程与目录。无需手动启动常驻 Redis。
- **外部模式（external）**。调用方提供并回收专用的 Redis 7 测试实例，通过 `REDIS_URL` 指定地址。不要连接日常开发、共享或生产实例。此模式下的浏览器场景无需本机 Redis 可执行文件，只清理自己的 `bsp:e2e:<runId>:` 前缀，需支持健康检查、读写、扫描、删除，以及房间服务使用的脚本和发布订阅。连接或清理失败会使检查失败，不会回退到内存。
- **GitHub Actions**。`browser-e2e` 独占固定版本的 Redis 服务容器，强制使用 external 模式。并行的 `redis-integration` 只负责服务端回归，不能为浏览器作业提供 Redis 或代替它的检查。

完整矩阵在两种本地模式下均须通过 Redis 支持的服务重启（`restart`）、跨节点归属恢复（`resync`）和离线成员清理（`reaper`，REQ-F037）。内存丢房对照 `memory-restart` 不计入恢复成功。查看[完整矩阵与报告](#m5-完整浏览器检查)。

## M0 浏览器可行性验证

在 Linux 或 WSL 的仓库根目录安装项目依赖。Ubuntu 24.04 另需 `ffmpeg`（支持 VP8 和 Opus）、`openssl`、`libnss3-tools`、`redis-server`、`redis-tools`、`xvfb` 和 `xauth`。首次执行 setup 需要联网，运行测试使用本机回环地址和自动生成的视频。

```bash
npm run bench:weak-network:setup
npm run bench:browser-spike -- --blank
npm run bench:browser-spike
npm run bench:browser-spike -- --audible
npm run bench:browser-spike -- --clock
xvfb-run -a npm run bench:browser-spike -- --headed
```

空白模式只检查浏览器启动和关闭。默认流程检查临时 Redis、两个扩展配置、证书、WSS、真实弹窗、剪贴板、worker 恢复和播放控制。`--audible` 保留接收端声音，必须观察到自动播放拒绝。`--clock` 只调整服务端的测试时钟。这三种选项互斥。`--headed` 可叠加使用，务必通过独立 Xvfb 运行，防止测试邀请串覆盖桌面剪贴板。请关闭会记录请求或 CDP 正文的调试开关。

报告输出到标准输出，可用 `npm run --silent bench:browser-spike` 取纯 JSON。探针使用本轮临时 HOME 和 NSS 证书库，不需要导入系统证书。M0 探针独立于浏览器矩阵的 Redis 模式。除空白模式外，它始终用本机 `redis-server` 和 `redis-cli` 验证临时实例，不读取 `REDIS_URL`。房间服务仍用内存。参见[结果及限制](./design/automated-real-browser-testing-design.zh-CN.md#m0-验证结果)。此命令只验证代表性路径。

## M1 基础设施自测

按[浏览器准备](#浏览器准备)安装项目依赖和 Chromium。`clients` 使用[所选 Redis 模式](#redis-模式)。无需线上账号。

```bash
npm run test:e2e:infra
npm run test:e2e:infra -- --scenario clients
npm run test:e2e:infra -- --scenario trace
npm test -w @bili-syncplay/e2e
```

默认运行两种自测，单独选择时未知名称会失败。`trace` 只打开无凭据页面并生成 Playwright trace。`clients` 验证独立构建、两端 Chromium、回环 WSS、弹窗建房和 worker 恢复，加载普通视频、多 P、番剧、活动及六种列表入口。该场景不启动原始 trace。默认启动和回收临时 Redis。设置 `REDIS_URL` 时只使用专用测试实例，需要允许 PING、读写、SCAN 和 UNLINK，运行完只清理本轮的前缀。

命令打印 `.tmp/e2e-artifacts/<runId>/`，运行目录在清理后删除。查看 `metadata.json`、`steps.json` 和 `summary.md` 判断结果。敏感场景保留遮罩截图、双端采样、事件类别、`catalog.json` 和 `evidence.json`。扫描失败时不要上传该目录。根测试和类型检查包括工作区的自测代码，运行浏览器仍需显式调用基础设施命令。

目录直接来自[需求规格](./design/automated-real-browser-testing-requirements.zh-CN.md#51-用户操作优先级与稳定键)。变更操作后复核键、优先级和策略，再更新 `packages/e2e/test/catalog.test.ts` 的摘要。基础设施自测只对建房核验完整真实证据。

## M2 双端冒烟测试

在 Linux 或 WSL 仓库根运行，需 Node 22.22 以上、OpenSSL、`libnss3-tools` 和带 VP8、Opus 的系统 FFmpeg。使用两个隔离的无头 Chromium、内存服务、临时 WSS 证书和本地生成的普通视频页。无需 Redis、B 站账号或线上服务。

```bash
npm run test:e2e:browser:smoke
npm run test:e2e:browser:smoke -- --scenario journey
npm run test:e2e:browser:smoke -- --scenario late-join
npm run test:e2e:browser:smoke -- --scenario audible
```

默认顺序执行前两个场景。未知选择、空执行、缺少必要断言、清理失败和超出 5 分钟预算都会返回非零。

- `journey` 从真实扩展弹窗设置并重读服务地址、建房、复制和输入邀请串、加入及分享。成员自动打开目标页面后，房主依次播放、跳转、切到 1.5 倍速、暂停，最后成员离开。核对两端 UI、管理 API、视频元素及播放消息。
- `late-join` 在房主 1.5 倍速播放时暂停服务端读取该连接的更新，保留至少 1.6 秒的旧快照，成员此时加入。按接收端记录的快照年龄与本地单调经过时长预测目标位置，并同时核对实际房主进度。观察结束后恢复读取。
- `audible` 是独立的有声负向对照，只去掉成员端静音。页面必须成功绑定，随后观察到原生 `NotAllowedError` 和接收端仍暂停才通过，不计入正向覆盖。

两条默认流程合计核验 11 个不同操作键。稳定窗口为 650 ms，播放位置差不超过 450 ms，暂停不超过 150 ms。中途卡住、错速或采样间隔过大会重新计时。每个主动操作最多 16 条上行更新，拒绝反向回声、序号回退和反复切换播放状态。详见[判定代码](../packages/e2e/src/oracles.ts)。

诊断保存在 `.tmp/e2e-artifacts/<runId>/`，包括 `playback.json`、`steps.json`、`evidence.json` 和遮罩截图。本地冒烟命令保留，CPU 和峰值内存只统计 Node 编排进程。CI 在完整矩阵中先执行两条冒烟场景，失败或超过 5 分钟即停止，不启动后续场景。

[浏览器周报与发布前检查](operations/browser-health.zh-CN.md)说明首轮预算、问题跟踪、专机接入条件和离线演练。

## 有界双端状态模型

在仓库根目录按冒烟测试准备 Chromium 和 FFmpeg，运行 `npm run test:e2e:browser:model -- --seed 701 --steps 18`。种子范围 1～4294967295，步数上限 9～18。模型沿用双端建房、复制邀请、加入和分享，按当前播放状态生成播放、暂停、快进和一次永久倍速，双端暂停后离房。每步前后检查总计 90 秒的运行预算，超时不再发起下一步，进行中的操作仍按自身超时退出并清理。

在 `.tmp/e2e-artifacts/<runId>/model.json` 核对计划、逐步断言、已通过的状态转换次数和重放命令。失败时保留首次失败前缀，包括出错的操作。使用同一提交、种子和步数上限重放，按顺序比对 `steps.json`、`evidence.json` 和双端 `playback.json`。仅比较已执行的前缀，不把后续未执行步骤或诊断重放计入门禁。真实页面变化按[夹具漂移处理流程](operations/browser-fixtures.zh-CN.md)核查。

## M3 弹窗、页面和导航

沿用 M2 的 Linux/WSL 环境、依赖和 Chromium 安装方式。从仓库根运行全套或按名称单独排查。

```bash
npm run test:e2e:browser:pages
npm run test:e2e:browser:pages -- --scenario navigation
```

| 场景                                       | 检查范围                                                                                           |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `addresses`、`default-address`、`failures` | WS 与 WSS、换址重连、地址调整、邀请与离房、等待中的禁用状态和服务器拒绝                            |
| `settings`、`confirmation`、`bootstrap`    | 设置持久化、剪贴板、创建和替换确认、打开共享视频、延迟初始化与失败                                 |
| `identities-0` 到 `identities-3`           | 九类页面的脚本注入、身份、标题、按钮和双端分享。按服务端分享频率限制拆分                           |
| `navigation`、`auto-next`                  | 手动选集后的本地播放隔离、前进后退、快速 SPA 切换、旧页面信息与番剧自然结束                        |
| `metadata`、`canplay`                      | 分别延迟元数据和可播放数据。初始保护结束后连续跳转，验证双方与房间保持暂停在 10 秒且成员不回写旧值 |
| `page-ui`                                  | 拖动、浮层开关、真实全屏进退和不同的对端播放提示                                                   |

全套按需求表 F010～F018、F020 和 F024～F028 独立核验 105 个操作键。每个场景单独检查本轮证据，最后比较操作集合。单独选择场景不会产生全套通过结论。输出目录与 M1 相同。所有页面均由本地夹具提供，浏览器不会访问线上 B 站。

只有 `bootstrap` 使用单独的诊断副本，暂缓或拒绝真实配置读取，并控制端口和状态查询的答复顺序。它不伪造设置或房间状态，运行后会复验原始构建摘要。其他场景直接加载生产构建。Chromium 在同站导航后可能保留已有用户激活，后续页面仍检查初始静音和媒体事件，首次加载维持严格的无激活检查。

## M3 播放与故障恢复

沿用 M2 的浏览器环境。全套按[所选 Redis 模式](#redis-模式)运行。单独执行 `hold` 验证长按操作，不执行 Redis 恢复场景。

```bash
npm run test:e2e:browser:resilience
npm run test:e2e:browser:resilience -- --scenario hold
```

全套串行执行 24 个场景，按需求表独立核验 62 个不同操作键。单选场景只检查本场景证据。

| 场景                                                          | 验证内容                                                                                                                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `duplex-owner`、`duplex-member`、`hold`、`buffer`             | 双向播放控制、纠偏时真实键盘长按 3×、远端事件、重建播放器与自然结束                                                                                            |
| `weak-spike`、`weak-backlog`、`weak-jitter`、`weak-sustained` | 保序延迟、持续恢复、服务端墙钟跳变和 v6 计时                                                                                                                   |
| `weak-periodic`                                               | 双下行每 10.5 秒的前 4.45 秒保序延迟 3.2 秒，持续两轮。逐端检查相邻样本，任一端倒退超过 1 秒即失败。恢复后验证真实后拖与在途普通进度交叉时，房间与对端仍能跟进 |
| `rejoin-full`                                                 | 断线后占满房间，确认四个新标签页和本地跳转无法绕过退避或越权发包。腾位后验证原身份、最新进度与双向操作                                                         |
| `weak-owner`、`weak-member`                                   | 分别对暂停、继续、跳转、永久倍速的下行帧注入持续延迟，命中后恢复                                                                                               |
| `worker`、`exit`、`offline`、`tab-reload`、`tab-close`        | 两次唤醒、同一用户目录重启、离线重连与首帧计时、文档替换和标签页重新认领                                                                                       |
| `membership`、`concurrent`、`superseded`                      | 成员与所有权变化、旧房进度积压时快速换房、近同时播放与跳转、打开标签页期间旧快照被新操作取代                                                                   |
| `restart`、`memory-restart`、`resync`、`reaper`               | 服务进程重启、内存丢房对照、双节点首次发布失败后的归属恢复和离线成员清理                                                                                       |

场景只访问本地服务。每个浏览器的代理独立转发 HTTP 预检和 WebSocket 数据。缓冲夹具触发媒体事件，`superseded` 暂缓真实建页调用的返回，`resync` 和 `reaper` 仅在隔离的服务子进程内拒绝首次目标发布。按运行 ID 查看 `.tmp/e2e-artifacts/` 下的 `server.json`（消息类型中的冒号记作斜杠）、`playback.json` 和 `evidence.json`。内存重启对照不计入恢复成功。

## M4 管理后台与公告

沿用 M2 的 Chromium 与 Linux/WSL 环境；`announcement-clients` 需要 FFmpeg（VP8/Opus）。命令会自动构建 protocol 与 admin-ui，然后从真实构建的管理页和真实扩展取证，无需线上 B 站、管理员账号或 Redis。

```bash
npm run test:e2e:browser:admin
npm run test:e2e:browser:admin -- --scenario admin-auth
npm run test:e2e:browser:admin -- --scenario admin-announcement
```

全套串行执行 14 个场景，按需求表独立核验 F040～F045 的 147 个操作键。单选场景只检查本场景证据，最后比较操作集合。`admin-*` 场景使用隔离的管理员浏览器与内存管理员配置；密码、会话和令牌只在测试进程内存生成与比较，敏感场景不保留原始 trace/HAR/网络正文，产物只记录 `sameBearer=true` 等布尔结果，截图在采集时遮罩。

| 场景                                                           | 验证内容                                                                                                                                                                                                                           |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admin-auth`                                                   | 登录失败与成功、会话过期、退出、已有 token 的重载恢复：首次 `/api/admin/me` 返回 503 后只点击错误页的“重试”，核对新请求携带同一 bearer 且未重新登录                                                                                |
| `admin-navigation`                                             | 从真实侧栏点击进入六个菜单，逐项核对 path、页头标题、唯一选中项与页面可见内容                                                                                                                                                      |
| `admin-pages`                                                  | overview、config、announcement 的加载、手动刷新、错误重试，以及 overview 的自动刷新开关；overview 同时核对 overview 与 readyz 查询                                                                                                 |
| `admin-rooms`                                                  | 房间列表加载/刷新/错误重试/自动刷新开关（详情抽屉保持打开并同时核对列表与详情查询）、keyword/status/include-expired 筛选、三种字段升降序（查询参数、排序指示与可区分行序）、分页与页大小、选择与取消选择、详情打开/关闭            |
| `admin-events`                                                 | 运行事件的加载/刷新/错误重试/自动刷新开关、八种筛选、分页与页大小、事件详情 JSON 打开/关闭                                                                                                                                         |
| `admin-audit`                                                  | 审计日志的加载/刷新/错误重试/自动刷新开关、六种筛选、分页与页大小、请求 JSON 打开/关闭                                                                                                                                             |
| `admin-role-viewer`、`admin-role-operator`、`admin-role-admin` | 三种角色分别启动独立管理员服务：viewer 隐藏写入口且直接写接口被 403 拒绝；operator 与 admin 各自证明写入口可见并通过真实 UI 调用治理成功                                                                                           |
| `admin-governance-single`                                      | 关闭房间、提前过期、清空共享视频、踢出成员、断开会话及批量关闭/批量过期的确认、原因、成功、部分失败与结果框关闭；原因写入审计日志由服务端记录核对                                                                                  |
| `admin-governance-cancel`                                      | 七个单项/批量取消操作逐一从真实按钮取消、重开检查表单与提交状态重置，并跨稳定窗口证明无治理请求、房间与真实扩展客户端状态不变                                                                                                      |
| `admin-governance-clients`                                     | 治理结果由真实扩展观察：关闭房间、清空视频、踢出成员、断开会话（清房、停止重连、专用错误）、批量关闭，以及提前过期/批量过期后离线客户端恢复连接观察到房间不存在                                                                    |
| `admin-announcement`                                           | 公告页固定轮询发现另一管理会话的变更，发布/替换/撤回的确认、原因、成功与取消，通知/警告、带/不带计划时间、四种表单拒绝条件及无写入的稳定窗口                                                                                       |
| `announcement-clients`                                         | 两个独立扩展与第三个晚加入扩展验证通知/警告（popup 与徽标、警告页内横幅并随真实全屏迁移）、替换、撤回、过期、晚加入；分别从 popup 和页内关闭，核对同客户端其他入口同步隐藏、同 ID 重入房不再出现、另一客户端不受影响、新 ID 仍显示 |

管理端固定轮询保持生产配置的 15 秒间隔；公告接收场景仅缩短服务端向扩展广播的轮询间隔，以便稳定观察同一生产路径。`admin-governance-cancel`、`admin-governance-clients` 与 `announcement-clients` 通过回环代理运行真实扩展成员，Node 夹具客户端只负责建立房间、成员和消息，不代替扩展 UI 证据。查看 `.tmp/e2e-artifacts/<runId>/` 下的 `admin.json`、`evidence.json`、`metadata.json` 和遮罩截图；服务端事件数组不记录原始载荷。

公告场景会暂缓旧查询，分别在刷新、替换、撤回完成后再交付原响应，并验证页面在稳定窗口内保留新状态。全屏进退均检查警告正文是否可见。每个扩展上下文有独立的遮罩截图，晚加入客户端对应 `member3-page-masked.png`。

`server.json` 中的 `collection.status` 区分采集完整（`complete`）、仅部分页可用（`partial`）和采集失败（`failed`）。后两种状态记录页码和脱敏原因。只有采集完整时，空数组才能证明没有事件。

## M5 完整浏览器检查

按[浏览器准备](#浏览器准备)安装依赖后，从仓库根目录选择一种 [Redis 模式](#redis-模式)。以下示例适用于 Bash。外部模式先将示例变量 `TEST_REDIS_URL` 设为专用实例的实际地址。运行器只读取 `REDIS_URL`，以下赋值仅对本次命令生效。

```bash
# 受管模式，忽略当前 shell 中可能已有的 Redis 地址
env -u REDIS_URL npm run test:e2e:browser

# 外部模式，未提供测试地址时直接退出
REDIS_URL="${TEST_REDIS_URL:?}" npm run test:e2e:browser
```

完整入口不接受场景筛选。两条冒烟场景在预算内通过后，页面、故障恢复和管理端各用独立进程并行执行。每组内部按顺序运行，只有故障恢复组继承 Redis 地址。任一组失败仍会等待其余组完成并收集诊断。定位单个场景使用 M2～M4 的分域命令。

- 查看 `.tmp/e2e-artifacts/<suiteId>/summary.md`、`traceability.md` 和 `traceability.json`。每个场景的独立子目录记录实际执行证据。汇总保留重复覆盖同一操作的完整执行组，强制检查 55 个场景、94 个 P0 和 222 个 P1 键。修改操作或断言合同时，先审查需求 §5.1、目录和单测的差异，再核对 `suite-coverage.ts` 的指纹。
- 在 Markdown 阅读器里打开 `traceability.md`。从需求跳到操作键、策略、必要断言及类别，再沿执行组链接查看场景、浏览器版本、页面、负责人和结果。场景表也能反查需求。结果只代表所选提交和本次套件。
- 解析 `traceability.json` 时，从 `requirements[].operationKeys` 找到 `operations[].groups`，按场景、运行、尝试和操作执行 ID 定位该组断言结果、证据 ID 和时间。`missingOperationKeys` 列出缺少执行组的操作，`controlScenarioIds` 单列对照。稳定性检查从同一批已核验执行组重建并比对 JSON 和 Markdown。
- 在 `traceability.json` 的 `scenarios` 中核对 `restart`、`resync` 和 `reaper`。三者的 `redis` 字段都应与选定的模式一致（`managed` 或 `external`）。
- 追踪报告记录实际访问的页面类型。内存重启对照 `memory-restart` 归属 REQ-F033，不计入恢复成功。失败报告以 `complete: false` 标记，保留此前通过核验的执行组。诊断缺失或扫描失败时查看摘要。运行目录仍存在时禁止上传该场景的文件。
- GitHub 的 `browser-e2e` 作业使用自己的固定版本 Redis 服务，独立于 `redis-integration`。只有明确允许的文档改动才跳过，权威需求表变动仍跑全套。上传前校验本次清单、文件摘要与敏感信息。成功时上传汇总与元数据，失败时增加通过扫描的诊断。上传步骤结束后只清理对应套件目录。
- 当前作业以 10 分钟为完整检查目标。查看 Actions 作业的实际起止时间，步骤摘要另列执行时间、CPU、峰值进程内存和产物大小。[主分支规则](https://github.com/sky1wu/Bili-SyncPlay/rules/30407005)要求来自 GitHub Actions 的 `browser-e2e`。单独运行冒烟或稳定性验证不能替代。见[切换记录与一次性耗时例外](reference/browser-e2e-gate.zh-CN.md)。

浏览器作业先用 `scripts/ensure-browser-tools.sh` 检查运行器已有的工具。只有缺少工具且现有索引无法完成安装时才刷新 APT 索引。完整矩阵需要 `certutil` 和 GNU `time`。可行性验证仍检查本机 Redis 7 和虚拟显示工具。

完整矩阵保留容器内的 `redis-cli ping` 健康检查。矩阵运行前后，宿主机通过项目已有的 `ioredis` 连接该作业的独立 Redis，执行 PING 并只读扫描 `bsp:e2e:*`。连接、扫描失败或发现残留键都会使检查失败。各场景仍只清理自己的前缀。

Ubuntu 24.04 x64 浏览器作业缓存 npm 下载内容，每次仍执行全新安装。为减少 Ubuntu 编解码依赖下载，`scripts/install-browser-ffmpeg.sh` 从固定 SHA-256 的 imageio-ffmpeg 安装包中提取静态 FFmpeg。升级时同步更新下载地址、摘要和二进制文件路径。本地运行继续使用 `PATH` 中的 FFmpeg。

### 托管平台故障

必需检查缺失、排队异常或中断时，保持合并阻断。先核对 PR 最新提交、检查名称和来源，再查看 [GitHub 状态](https://www.githubstatus.com/) 与作业日志。保留首次尝试的链接、提交、失败步骤和脱敏诊断。区分平台事件、测试环境问题和产品回归，缺少证据时保持待查。

平台恢复后，记录事件和处置依据，再对同一提交恢复受影响的检查，或将修复提交推送至 PR。复核完整矩阵、追踪报告和 Redis 清理结果后再合并。不得删除规则、临时绕过门禁或反复重跑直到变绿。稳定性统计仍保留首次结果。

### 浏览器稳定性验证

在 Actions 的 **Browser E2E soak** 中手动选择 2 轮试跑或 100 轮正式验证。默认 2 轮。正式验证需要维护者明确确认。首次引入工作流时，同仓库 PR 可在创建时修改 `.github/workflows/browser-e2e-soak.yml` 并在描述中加入 `<!-- browser-e2e:pilot -->`，只启动 2 轮。后续推送不会重复触发。常规 PR 检查单独运行，不计入试跑。

每轮复用同一份 `browser-e2e.yml`，最多 4 轮并发。每个作业都从头安装依赖，独占 Redis 服务，强制执行完整矩阵。检查结束后只读扫描专用服务的测试前缀，发现残留即报错。只统计第一次尝试。重跑不能覆盖原结果，新的正式测量应另开独立批次。

查看 `browser-soak-report` 中的 `soak.md` 和 `soak.json`。单轮预算按 GitHub 作业起止时间计算，包含初始化、上传和清理。CPU、峰值进程 RSS 取自完整命令，字节数为该轮经校验的待上传文件总量（不含统计文件自身）。汇总逐轮重验操作证据、Redis 重启、双节点清理、管理端场景及零键对照。缺少作业或证据时仍保留该轮并计入失败。

试跑不能替代 100 轮。场景失败先记为 `needs-triage`，按原始作业链接和诊断核实产品或基础设施根因。记录各轮处理结论，核对每轮 600 秒预算及基础设施失败最多 1 轮的标准。报告不会自动修改分支保护。

## 双端弱网测试

在 Linux 或 WSL 的项目根目录运行。先安装项目依赖，再执行一次 `npm run bench:weak-network:setup`，它将 Playwright Core 安装到 `bench/node_modules`，并准备 Chromium 和 FFmpeg。使用系统 FFmpeg 时可指定 `FFMPEG_PATH`。

```bash
npm run bench:weak-network -- --scenario spike
npm run bench:weak-network -- --scenario spike --duration-seconds 70 --baseline 1fb366a
npm run bench:weak-network -- --scenario sustained --clock-step-ms 1250 --clock-step-at start
npm run bench:weak-network -- --baseline 1fb366a --output .tmp/weak-network/comparison.json
```

每组测试启动两个独立的 Chromium 配置、一个内存同步服务和一个本机 WebSocket 代理。A 建房并分享，B 加入。两个浏览器都加载完整扩展。脚本在本地拦截视频页请求并播放生成的 WebM，不需要登录或访问 B 站。基线只从指定的本地 Git 提交提取 `extension/src`，两组共用当前构建脚本、协议和服务端。仅使用可信且兼容的提交。构建和浏览器配置放在临时目录，不覆盖 `extension/dist`。

默认顺序执行全部场景，每组注入 15 秒，再观察 8 秒。可用 `--duration-seconds` 和 `--recovery-seconds` 调整。默认 `--link b` 影响 B 端双向通信，也可选 `a`、`a-up`、`a-down`、`b-up`、`b-down`。代理按方向保序，只延迟应用消息。若所选方向没有播放消息命中延迟，测试会报错。

| 场景                | 行为                                                                       |
| ------------------- | -------------------------------------------------------------------------- |
| `normal`            | 每个方向 20ms，单端往返约 40ms                                             |
| `spike` / `backlog` | 每分钟每个受影响方向的第一条播放中消息延迟 1.4 秒或 5 秒，后续消息按序释放 |
| `sustained`         | 每个受影响方向持续延迟 1.5 秒                                              |
| `jitter`            | 逐条消息循环注入 20～1500ms 的延迟                                         |
| `controls`          | 正常网络下由 A 点击暂停、继续、快进 5 秒、切换至 1.5 倍速，检查 B 的响应   |

默认报告为 `.tmp/weak-network/results.json`。每约 200ms 采样一次，`driftMs` 为 A 减 B 的播放位置差，汇总使用绝对值。每端记录 `seeking` 事件和实际倍速变化的次数与每分钟频率，包含恢复期和主动操作，一次操作可能产生多个事件。`recoveryMs` 表示停止注入后，首次连续 2 秒都在播放且误差不超过 450ms 的起点，`null` 表示观察期内未达到。操作响应时间为两端事件记录的近似时间差。切勿把模拟视频结果等同于真实 CDN、解码卡顿或丢包测试。

指定 `--clock-step-ms` 后，测试服务端使用独立的模拟时钟。正数拨快，负数拨慢，0 用于无校时对照。`--clock-step-at` 可选注入开始（`start`）、中途（`middle`）或恢复（`recovery`）。该选项不改宿主机时间。下行记录里的 `serverMs`、`mediaMs`、`relayMs` 分别表示相邻快照的服务端时间差、按倍速换算的媒体时长和连接内发送间隔。

## 基准压测

`bench/` 下提供了可复现的基准脚本，覆盖三类主要高负载场景。

命令：

```bash
npm run bench:single-room
npm run bench:redis-broadcast
npm run bench:reconnect-storm
npm run bench:ci-light
```

每个脚本都会把标准化 JSON 打到 stdout，也可以用 `--output <path>` 落盘。

示例：

```bash
npm run bench:single-room -- --output .tmp/bench-single.json
npm run bench:redis-broadcast -- --duration-seconds 30 --sample-watchers 12
npm run bench:reconnect-storm -- --members 500 --output .tmp/bench-reconnect.json
```

默认场景：

- `bench:single-room`：单节点、单房间、100 成员，`playback:update` 以 10 Hz 连续发送 60 秒
- `bench:redis-broadcast`：两台 room node 通过 Redis 互联，负载与上面一致，owner 固定在节点 A，其余成员固定在节点 B
- `bench:reconnect-storm`：同一房间 500 成员先断线，再同时带旧 `memberToken` 回连
- `bench:ci-light`：面向 CI 的轻量烟雾基线，覆盖一个小规模单节点广播场景和一个小规模重连风暴场景

CI 基线行为：

- `bench:ci-light` 会读取 `bench/ci-light-baseline.json`，运行轻量场景，并输出 `results.json`、`comparison.json` 和 `summary.md`。
- CI 只在“明显退化”时失败：错误率超过配置上限，或 `P95` 延迟超过基线倍数阈值。
- `.github/workflows/ci.yml` 会把这些结果作为 artifact 上传，方便在 PR 里回看原始数据。

Redis 行为：

- `bench:redis-broadcast` 在设置了 `REDIS_URL` 时会直接复用该实例。
- 如果没有设置 `REDIS_URL`，且 `PATH` 中存在 `redis-server`，脚本会自动拉起一个临时本地 Redis。
- 结果 JSON 结构固定、便于 diff：配置、吞吐、延迟百分位（`P50` / `P95` / `P99`）和错误率都会按同一 schema 输出。

结果结构：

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

说明：

- 广播延迟默认只从可配置数量的 watcher socket 采样，避免压测器自己在每次广播上串行等待全量客户端确认。
- 重连延迟统计的是从 socket 打开到回房后收到第一条 `room:state` 的完整耗时。

构建全部内容：

```bash
npm run build
```

使用固定的 Chrome 扩展 ID 构建扩展：

```powershell
$env:BILI_SYNCPLAY_EXTENSION_KEY="<chrome-web-store-public-key>"
npm run build -w @bili-syncplay/extension
```

如果设置了 `BILI_SYNCPLAY_EXTENSION_KEY`，构建会把它写入 `extension/dist/manifest.json` 的 `manifest.key`。这里应使用与你在 Chrome Web Store 发布项对应的同一个公钥，这样本地加载的扩展才能和已发布版本保持相同的扩展 ID。

运行工作区测试。真实 Chromium 场景请参见[端到端测试](#选择端到端测试)。

```bash
npm test
```

当前仓库中的测试覆盖包括：

- protocol 客户端消息校验
- server WebSocket 校验、认证、Origin 过滤和限流检查
- background 房间状态竞态处理

也可从仓库根运行以下工作区命令。显式 Redis 回归使用上文的专用测试地址 `TEST_REDIS_URL`。

```bash
npm run test -w @bili-syncplay/protocol
npm run test -w @bili-syncplay/server
REDIS_URL="${TEST_REDIS_URL:?}" npm run test:redis -w @bili-syncplay/server
npm run test -w @bili-syncplay/extension
```

Redis 集成测试说明：

- `npm run test -w @bili-syncplay/server` 会保留 Redis 专项测试为可选项；未配置 `REDIS_URL` 时可能跳过
- `npm run test:redis -w @bili-syncplay/server` 是显式的 Redis 回归测试入口
- 在仓库根目录也可以运行 `npm run test:server:redis`
- 这些显式 Redis 测试命令要求设置 `REDIS_URL`，缺失时会直接失败

## 代码组织约定

仓库遵循“薄入口 + 具名模块”的组织方式。运行时视角——系统组成、同步数据流与 controller 职责——见[架构概览](./architecture.zh-CN.md)。

- `extension/src/background`
  - `index.ts` 只负责装配
  - 运行态统一收敛在 `state-store.ts`
  - socket、room session、popup state、diagnostics、tab 协调分别由独立 controller 承载
- `extension/src/content`
  - `index.ts` 只负责装配
  - 运行态统一收敛在 `content-store.ts`
  - 播放同步、room-state hydration、导航、视频绑定、分享识别由独立 controller 承载
- `extension/src/popup`
  - `index.ts` 只负责装配
  - 本地 UI 状态统一收敛在 `popup-store.ts`
  - template、refs、render、actions、background port 同步各自独立
  - 首次状态查询和端口订阅等待后台初始化结束（包括失败状态）；收到状态后才挂载可编辑控件，避免把构建默认值当作已恢复的设置
- `extension/src/shared`
  - 扩展端共享 helper 必须沉淀在这里，例如共享视频 URL 归一化，不要回到各入口文件各写一份
- `packages/protocol/src`
  - 协议类型位于 `types/*`
  - 类型守卫位于 `guards/*`
  - `index.ts` 保持兼容导出面
- `server/src`
  - `app.ts` 只负责运行时装配
  - 环境变量解析位于 `config/*`
  - bootstrap 拼装位于 `bootstrap/*`
  - admin 路由分发位于 `admin/routes/*`

回归测试按这些边界组织，不只覆盖“功能能不能跑通”，也覆盖 store/controller/helper 的关键行为。

## 贡献约束

后续继续改仓库时，默认遵守以下约束：

- 优先把新行为放进已有具名模块，而不是继续拉长 `index.ts`
- 入口文件只保留初始化、依赖装配和监听注册
- 共享规则只能有一个可信来源；不要重新引入本地 `normalizeUrl()` 包装或重复 parser
- 新增状态优先进入对应 store，不再随手增加新的顶层可变变量
- 如果一个文件同时开始混入状态、IO 和业务决策，应在它再次膨胀前拆分
- 修改 store、controller、helper、protocol guard、server config/router 边界时，必须同步补或改对应测试

建议提交前自检：

```bash
npm run lint
npm run format:check
npm run typecheck
npm run build
npm test
```

启动本地服务器：

```bash
npm run dev:server
```

默认服务器地址：

```text
ws://localhost:8787
```

开发说明：

- `@bili-syncplay/server` 依赖 `@bili-syncplay/protocol` 的构建产物
- 对于全新本地环境，优先使用 `npm run build`，而不是单独构建 `server`
- 扩展默认不会永久保持 socket 连接；只有在会话状态中已存在房间，或用户创建 / 加入房间时才会建立连接
- 重新进入已有房间需要保存的 `joinToken`；自动重连会携带缓存的 `memberToken`，只有显式离开或管理端终止会话时才丢弃
- 如果你修改了协议类型或消息校验，需要重新构建 `packages/protocol` 和 `server`
- 本地服务器默认会拒绝扩展连接，除非 `ALLOWED_ORIGINS` 包含当前 `chrome-extension://<extension-id>`
- 你可以在 `chrome://extensions` 中查看未打包扩展的 ID

Chrome 显示的扩展版本来自 `extension/dist/manifest.json`。
构建过程中，该 manifest 版本会根据根目录 `package.json` 自动生成。

## 运行时行为

- 如果用户在加入房间前点击 `Sync current page video`，扩展会先提示创建房间
- 如果房间当前已经共享了另一个视频，弹窗会在替换前请求确认
- background service worker 只会转发当前识别为共享标签页的播放更新
- 切换服务器地址会取消正在进行的连接尝试。同一服务从 `ws` 升级到 `wss` 时可以保留房间，允许使用同一主机的不同端口。更换主机、路径、查询参数、单独换端口或降级到 `ws` 时，先清除原房间再保存新地址。
- 如果持久化的服务器地址非法，扩展会保留该值并阻止自动重连，直到用户修正地址
- 支持的播放页面依赖 Bilibili 的 DOM 和 URL 模式，因此如果 Bilibili 后续改版，festival 页面和稍后再看页面可能需要兼容性更新

## 状态持久化

扩展有意按生命周期拆分持久化状态：

- `chrome.storage.session`: `roomCode`, `joinToken`, `memberToken`, `memberId`, `roomState`
- `chrome.storage.local`: `displayName`, `serverUrl`

实际影响：

- 浏览器重启后不会自动恢复之前的房间
- 自定义服务器地址会在浏览器重启后保留
- 房间会话态与用户偏好会分别持久化，房间状态写入失败不会把 `serverUrl` 或 `displayName` 留在半更新状态
- 只有在浏览器会话中仍保留 `roomCode` 和 `joinToken` 时，弹窗才能重新进入当前房间
- `memberToken` 在自动重连时保留并随重新加入发送；显式离开或管理端终止会话时被清除，之后重新加入会拿到新 token
- 如果持久化的服务器地址非法，扩展会保留原始值并停止自动重连，直到地址被修正
- 关闭浏览器后，下次启动不会自动恢复之前的房间

## 故障排查

常见的开发侧失败场景：

- `无法连接到同步服务器。`：扩展无法访问配置的服务器地址，或由该地址推导出的 HTTP 健康检查失败。
- 服务端日志反复出现 `origin_not_allowed`：`ALLOWED_ORIGINS` 没有包含当前 `chrome-extension://<extension-id>`
- `房间不存在。`：请求的房间号在当前服务器实例上不存在。
- 服务重启后如果看到 `房间不存在。`，也可能表示该房间已经超过空房保留期并被清理。
- `加入码无效。`：邀请串错误、已失效，或来自其他房间。
- `成员令牌无效。`：当前会话丢失了房间绑定、服务端已经重启，或客户端需要重新加入以获取新 token。
- `请求过于频繁。`：某个房间操作或同步消息触发了配置的限流。
- 握手阶段返回 `403`：请求的 `Origin` 不在 `ALLOWED_ORIGINS` 中，或者在 `ALLOW_MISSING_ORIGIN_IN_DEV` 关闭时缺少 `Origin`。
- 连接级 IP 限制看起来未生效：检查反向代理的 socket IP 是否已加入 `TRUSTED_PROXY_ADDRESSES`；默认情况下服务器只使用真实 socket 地址。
- `请先打开一个哔哩哔哩视频页面。`：当前活动标签页 URL 不匹配扩展内容脚本的目标页面。
- `当前页面没有可播放的视频。`：内容脚本已加载，但页面没有暴露可用的视频载荷。
- `无法访问当前页面。`：Chrome 无法把消息传给内容脚本，通常是因为加载未打包扩展后没有刷新页面，或当前标签页 URL 不受支持。

常用检查：

```bash
# 服务器健康检查
curl http://127.0.0.1:8787/

# 服务器测试
npm run test -w @bili-syncplay/server

# Redis 集成回归，先将 TEST_REDIS_URL 设为专用测试实例的地址
REDIS_URL="${TEST_REDIS_URL:?}" npm run test:redis -w @bili-syncplay/server

# 完整多节点回归
REDIS_URL="${TEST_REDIS_URL:?}" npx tsx --test server/test/multi-node-*.test.ts

# 协议测试
npm run test -w @bili-syncplay/protocol

# 扩展测试
npm run test -w @bili-syncplay/extension
```

Chrome 侧调试建议：

- 在 `chrome://extensions` 查看扩展 service worker 日志
- 从 `chrome://extensions` 复制未打包扩展 ID，并加入 `ALLOWED_ORIGINS`
- 重新构建 `extension/dist` 后，重新加载未打包扩展
- 扩展重新加载后，刷新已打开的 Bilibili 标签页，以便重新注入内容脚本

## 构建发布包

在发版分支上选择 npm 和两种浏览器都接受的三段式版本 `X.Y.Z`。每段是 0 到 65535 的整数，不能含前导零。版本不能为 `0.0.0`，也不能带 `-rc.1` 等后缀。输入无效时，脚本在修改文件前退出。打包脚本在替换压缩包前还会核对根包、扩展包与构建清单的版本是否一致。

将 `X.Y.Z` 换成选定的版本，更新工作区。

```bash
npm run release:version -- X.Y.Z
```

该命令会更新：

- 根目录 `package.json`
- `packages/protocol/package.json`
- `packages/admin-ui/package.json`
- `server/package.json`
- `extension/package.json`
- `extension/public/manifest.json`
- `package-lock.json`

脚本使用 Prettier 格式化各包的清单和扩展清单，锁文件由 npm 更新。提交前仍需运行常规检查。

构建扩展发布包：

```bash
npm run build:release          # Chrome/Edge + Firefox
npm run build:release:chrome   # 仅 Chrome/Edge zip
npm run build:release:firefox  # 仅 Firefox zip + xpi
```

输出：

```text
release/bili-syncplay-extension-v<version>-chrome.zip
release/bili-syncplay-extension-v<version>-firefox.zip
release/bili-syncplay-extension-v<version>-firefox.xpi
```

Firefox 的 `.xpi` 与 ZIP 内容完全相同，均未签名。GitHub Release 工作流也不会签名。[临时测试](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)时，在 `about:debugging#/runtime/this-firefox` 中载入 `extension/dist-firefox/manifest.json`。重启 Firefox 后，临时扩展会被移除。

在 Firefox 正式版或 Beta 中持久安装，需要先通过 addons.mozilla.org [取得 Mozilla 签名](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)，再分发签名后的版本。自行分发同样需要签名。

## 自动化 GitHub Release

发布后的商店送审、凭据配置、验收和故障恢复见[商店自动送审与低峰部署](./operations/release-automation.zh-CN.md)。

`v*` 标签会触发两个 GitHub Actions 工作流：

- `release.yml` 构建双浏览器目标，并创建 GitHub Release，附带 Chrome/Edge zip 与 Firefox zip + xpi
- `docker-release.yml` 构建服务端容器镜像并推送 GHCR（`ghcr.io/sky1wu/bili-syncplay-server`）；配置了 `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` 仓库 secrets 时同步推送 Docker Hub，未配置时跳过且不影响发布

通过 PR 合并版本变更，等合并提交的 CI 通过。将 `MERGED_SHA` 换成这次合并的提交号，核对该提交中的版本并替换 `X.Y.Z`，只推送对应的标签。

```bash
git fetch origin main
git show MERGED_SHA:package.json
git tag vX.Y.Z MERGED_SHA
git push origin refs/tags/vX.Y.Z
```
