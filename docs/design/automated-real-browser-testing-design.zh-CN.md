# 自动化实机测试：技术设计

**M5 已启用 `main` 的 `browser-e2e` 必需检查，冒烟场景在完整矩阵内先执行。** 参见[运行指南](../development.zh-CN.md#m5-完整浏览器检查)。

**设计基线为 `14b5cfb`（#343）。** 后续托管实测和本次切换的预算例外见[E2E-506 一次性验收记录](../reference/browser-e2e-gate.zh-CN.md)。

相关文档：

- [需求规格](./automated-real-browser-testing-requirements.zh-CN.md)
- [实施任务](./automated-real-browser-testing-tasks.zh-CN.md)

## 1. 设计摘要

采用四层测试金字塔，而不是让所有场景都依赖真实 Bilibili：

1. 保留现有单元、组件、协议、Redis、多节点和基准测试。
2. 新增每个 PR 必跑的确定性 Chromium 双客户端 E2E：真实扩展、真实浏览器、真实服务端，可控页面和媒体。
3. 新增受保护 Windows runner 上的 Chrome、Edge、Firefox 实机 smoke，并保留 WSL 服务端与 Windows 浏览器的跨时钟域组合。
4. 新增低频真实 Bilibili canary，用来发现 DOM、SPA 导航和播放器集成漂移；它不替代确定性门禁。

核心取舍是把两类故障拆开：

- 产品链路故障应在不联网的确定性层稳定复现并阻止合并。
- Bilibili、账号、CDN、浏览器自动更新等外部故障应在实机/真实站点层被看见，但不能随机污染每个 PR。

## 2. 设计决策

### D1：Chromium 主执行器使用 Playwright

原因：

- Playwright 能以 persistent context 加载 MV3 unpacked extension，并能取得 service worker、page、popup、trace 和网络路由。
- 两个 persistent context 可以自然表达两个隔离用户。
- admin-ui 可以复用同一测试运行器，不需要再维护一套浏览器断言框架。
- 现有 [双端基准](../../bench/weak-network.mjs) 已验证两个隔离的浏览器配置、独立构建、回环服务和媒体采样，M0 可直接从这些实现开始。

限制：

- Playwright 扩展测试的可靠基线是其自带 Chromium，不能把结果标成稳定版 Chrome/Edge 已验证。
- 扩展必须使用 persistent context；普通 `browser.newContext()` 不适用。
- 纯渲染和输入可直接打开 `chrome-extension://<id>/popup.html`。分享和打开共享视频必须保留真实活动标签页，使用 action popup。先记录活动 tab，再调用 `chrome.action.openPopup()`。若 Playwright 未返回 Page，通过 CDP `Target.getTargets` 匹配当前扩展的 `popup.html`，核对新增的 `POPUP` 上下文和活动 tab，附加到唯一目标后使用浏览器输入事件。找不到、匹配不唯一或活动页被替换均失败，不能退回到直接发送 `popup:*`。
- `REQ-F032` 另测 worker 冷启动。普通弹窗场景可以从运行中的 worker 发起打开动作。终止以后不得为了打开弹窗先在目标 worker 求值。M0 必须验证浏览器外部入口或与目标 worker 独立的扩展页能触发真实 action popup，并记录新文档、端口和执行上下文的时序。无法证明唤醒来源时保留该项未验证，先调整适配器再进入 M1。
- [弹窗初始化](../../extension/src/background/chrome-runtime-bus.ts)需要区分连接发起和首个可用状态。popup 先连接端口再发查询，二者都等初始化完成才接收状态。首份有效状态可以来自任一路径，迟到查询不可覆盖较新的设置。随后独立等待重连和房间同步。重载内容页时记录按钮设置、公告与房间查询，按实际首事件归因。
- 不使用脆弱的操作系统坐标点击作为主要入口；坐标点击只可能作为稳定版浏览器最外层 smoke，不能承载功能矩阵。

官方能力参考：

- [Playwright：Chrome extensions](https://playwright.dev/docs/chrome-extensions)
- [Chrome：End-to-end testing for Chrome Extensions](https://developer.chrome.com/docs/extensions/how-to/test/end-to-end-testing)
- [Chrome：Test service worker termination with Puppeteer](https://developer.chrome.com/docs/extensions/how-to/test/test-serviceworker-termination-with-puppeteer)

### D2：Firefox 使用独立 WebDriver 适配器

Playwright 的 extension fixture 不覆盖 Firefox 扩展，因此 Firefox lane 使用 Firefox 专用构建加 Selenium/geckodriver：

- 构建 `extension/dist-firefox`，再生成或直接临时安装 XPI。
- 使用全新 Firefox profile；通过 WebDriver 临时安装 addon。
- 用 WebDriver 驱动 Bilibili 页和 popup；以用户可见状态断言，不依赖 Chromium service worker API。
- Firefox 随机内部 UUID 由启动后的浏览器实例发现；测试服务端精确放行该 Origin，或仅在专用 Firefox 场景使用格式受限的 `ALLOW_ANY_FIREFOX_EXTENSION_ORIGIN`。
- Firefox 不复用 Playwright route。它通过仅作用于临时 profile 的代理或 DNS 映射，把 `www.bilibili.com` 和 `api.bilibili.com` 指向回环 HTTPS fixture server；测试 CA 只导入该临时 profile，绝不修改操作系统 hosts 或系统信任库。

参考：[Selenium Firefox API](https://www.selenium.dev/selenium/docs/api/javascript/module-selenium-webdriver_firefox.html)。

### D3：新增独立 `@bili-syncplay/e2e` workspace

M1 已在 [packages/e2e](../../packages/e2e/package.json) 建立私有 ESM 工作区。当前按职责分为运行与清理、构建、服务端、Redis、浏览器、页面、诊断和证据模块。底层 CDP、TLS、进程控制和媒体生成与 M0 共用。下列目录树描述后续扩展方向，尚未实现的管理页面模型和播放判定器由对应阶段补充。

拟议目录：

```text
packages/e2e/
  package.json
  playwright.config.ts
  tsconfig.json
  fixtures/
    media/
    pages/
  src/
    fixtures/
      bilibili-site.ts
      browser-client.ts
      extension-build.ts
      server-runtime.ts
      test-run.ts
    models/
      admin-page.ts
      bilibili-page.ts
      popup-page.ts
    oracles/
      playback.ts
      room.ts
      stability.ts
    policy/
      timing.ts
      matrix.ts
    reporting/
      artifacts.ts
      metadata.ts
  test/
    smoke/
    popup/
    playback/
    navigation/
    lifecycle/
    admin/
    model/
```

选择 workspace 而非散落在 `scripts/` 的原因：

- 明确拥有依赖、tsconfig、测试目录和命令。
- 测试源码能进入仓库 `npm run typecheck`，符合每个 package 的 `test/**` 必须被类型检查覆盖的规则。
- fixture、page model、oracle 和场景分层，避免把进程编排、DOM 操作和业务断言写进同一个超长测试文件。

`packages/e2e` 不生产运行时包。根脚本只负责按明确顺序调用构建和测试，不复制编排逻辑。

### D4：不在生产代码增加万能测试后门

测试优先从用户入口和公开浏览器 API 驱动：

- popup 操作通过 DOM 和 `chrome.runtime` 的真实监听链路。
- 播放操作通过页面中的真实 `HTMLVideoElement`。
- 房间观察通过 popup、接收端播放器和公开 admin API。
- service worker 终止通过 Phase 0 已验证的浏览器调试协议路径，而不是新增生产消息；终止前后要用目标 ID、worker 执行上下文、触发入口实际发出的首个生产事件和恢复后的用户消息闭环证明被关闭的是当前生产 worker。popup 周期还要证明旧文档/port 已关闭、新文档确实创建；popup port 或 content 设置 hydration 等先行事件必须如实记录，不能为了让后续查询/房间 hydration 看似负责唤醒而绕过真实入口，也不能用仍存活的 Playwright Worker 句柄证明旧执行上下文存活。

只允许添加以下窄观测能力，并要求单独评审：

- 稳定且语义化的 DOM 属性，例如对无可访问名称控件补 `aria-label`。
- 已对用户或故障排查有价值的结构化日志。
- 构建时完全剔除且有测试证明不会进入发布包的 test-only 入口。

不得添加“直接设置房间状态”“跳过 Origin 校验”“强制认定当前页为共享视频”之类会绕过被测链路的接口。

### D5：页面夹具保留 Bilibili URL，内容保持最小可控

内容脚本只匹配 `https://www.bilibili.com/...`，因此确定性测试也必须让浏览器认为页面位于该 Origin。首选方案：

1. 在 context/page 导航前注册 Playwright route。
2. 对受支持的 Bilibili URL fulfil 最小 HTML 页面和本地合成媒体。
3. 对 `https://api.bilibili.com/x/web-interface/nav` fulfil 游客或专用用户响应。
4. 保留地址栏 URL、history 和 SPA navigation 语义，使 manifest 匹配、URL 归一化和导航控制器都走生产路径。

Phase 0 spike 必须证明 route-fulfilled 主文档仍会触发 manifest content script 注入和 page bridge。如果目标 Chromium 版本不满足这一点，回退方案是专用 HTTPS fixture server 加浏览器 `host-resolver-rules`，而不是扩大生产 manifest 的 host 权限。

Firefox 确定性 lane 始终使用回环 HTTPS fixture server，因为 Selenium/geckodriver 不能复用 Playwright route。Phase 0 必须在临时 Firefox profile 中选定并记录一种可重复的 profile 级代理或 DNS 映射方案，给 `www.bilibili.com`、`api.bilibili.com` 提供由临时测试 CA 签发的证书，并证明：地址栏和页面 Origin 仍是 Bilibili、content script 与 page bridge 会注入、所有目标请求均命中本地 fixture、未发生公网回退。profile 删除即撤销映射和证书信任。

页面夹具约束：

- 只实现扩展实际依赖的 DOM、页面快照和导航信号，不复制整页 Bilibili HTML。
- 每种受支持路由有独立 fixture contract。
- 依照需求 §4.2 为九类路由提供不同的视频 ID 和标题。`ep` 与 `ss` 分别构造陈旧页内数据和滞后地址栏。六种列表入口各测 `bvid`、`cid` 和 `p` 在规范 URL 中的作用，缺 `bvid` 时禁止凭列表 ID 猜测视频。
- 提供可控制的 metadata 延迟、buffering、视频元素重建、自动连播和快速连续导航。
- 全屏夹具提供真正的 `requestFullscreen()` 与 `exitFullscreen()` 按钮。分享按钮在全屏中移除，退出后回到 `document.body`。每次切换后重新触发 toast，核验当前挂载点。有置顶警告时还要验证它随 `fullscreenchange` 立即迁移，无需等待新 toast。
- 为 `playback.user.hold-fast-forward` 提供与当前 Bilibili 语义一致的键盘契约：短按 ArrowRight 仍是 5 秒 seek，持续按住并进入重复 keydown 后才把 live rate 临时切到 3×，keyup 恢复长按开始时保存的 rate；场景必须用浏览器键盘 API 驱动这条页面路径，不能由测试直接写媒体属性。
- 确定性同步媒体包含音轨但从初始 HTML 就带 `muted` 属性，并在任何生产脚本绑定前把实例的 `muted` 属性设为 `true`；页面 contract 暴露只读断言证明两端首个远端 play 前仍静音。browser/page fixture 不得先调用 `play()` 制造用户激活，也不得用 `--autoplay-policy=no-user-gesture-required` 等启动参数绕过全新 profile 的默认策略。另保留一个从相同 contract 单独取消静音的诊断变体，确认默认策略拒绝远端有声 `play()` 时 `NotAllowedError` 及生产诊断可见。
- 媒体为短小、自有或明确可再分发的测试资源；至少包含足够时长执行 seek、倍速和 ended 场景。

## 3. 总体架构

```mermaid
flowchart LR
  subgraph runner[GitHub-hosted runner / protected Windows runner]
    orchestrator[E2E orchestrator]
    fixtures[Bilibili route + media fixtures]
    artifacts[Artifact collector]

    subgraph owner[Owner persistent profile]
      opopup[Popup]
      obg[Background]
      opage[Content + video]
    end

    subgraph member[Member persistent profile]
      mpopup[Popup]
      mbg[Background]
      mpage[Content + video]
    end

    server[Real SyncPlay server]
    admin[Admin UI browser context]
  end

  orchestrator --> owner
  orchestrator --> member
  orchestrator --> admin
  fixtures --> opage
  fixtures --> mpage
  obg <-->|WebSocket| server
  mbg <-->|WebSocket| server
  admin <-->|HTTP admin API| server
  owner --> artifacts
  member --> artifacts
  server --> artifacts
```

## 4. 组件设计

### 4.1 Test run coordinator

每次运行创建一个 `runId`、一个经校验的运行时临时根和一个独立 artifact 暂存根，负责：

1. 记录 commit、OS、浏览器版本和随机种子。
2. 先在随机回环端口启动本次运行独占的 bootstrap sink；WSS 场景还须在浏览器启动前生成本次 run 的临时 CA、SAN 只包含 `wssUrl` 实际回环主机名/IP 的叶证书，以及仅供隔离 profile 使用的信任描述。再用 `BILI_SYNCPLAY_DEFAULT_SERVER_URL` 把测试构建的默认地址指向 sink。在本轮独占目录调用生产构建脚本，校验 manifest 后原子发布到 `.tmp/e2e-runtime/<runId>/extension/<target>/`。浏览器只加载这份固定产物。sink 只处理启动探测并记录意外请求，不承载房间协议。
3. 使用上一步的可选信任描述启动 owner/member 浏览器上下文并发现扩展 ID/Origin；此时任何自动连接只能命中 bootstrap sink，不能接触日常开发服务或公网。默认并发只有在两个 run 同时构建、启动和重启 background 的隔离压力测试通过后启用；此前 Playwright 固定 `workers: 1`。
4. 以发现的 Origin 启动真正的同步服务端；端口使用 `listen(0)` 取得。需要核验 `wss://` 时，再启动只转发到该实例的受管 TLS facade；它使用本次 run 的临时证书和独立随机回环端口，同时代理 HTTPS 普通请求与 WebSocket upgrade。
5. 把真正的 `ws://` 或 `wss://` 服务端 URL 交给 page model，由 popup UI 保存；若当前尚无房间操作，继续通过 create/join 用户入口触发连接，再确认握手并关闭 bootstrap sink。`adjust-default` 单独运行，保留 sink 直到观察到默认地址上的探测与预期拒绝。
6. 运行场景并持续收集浏览器、worker 和服务端日志到 artifact 暂存根。
7. 先关闭浏览器，再等待同步服务端与 fixture server 完整 shutdown，最后只清理运行时临时根；完成的 artifact 暂存根保留给调用方或 CI 上传步骤。

所有资源进入显式 LIFO disposer stack。某一步启动失败时仍运行已注册 disposer；任何 disposer 超时都会写入结果并使 job 失败。

完整矩阵通过 `RedisRuntimeFixture` 取得 Redis。未设置 `REDIS_URL` 时采用 managed 模式：校验受支持的 `redis-server` 版本，生成关闭持久化且只绑定回环地址的临时配置，以随机端口启动子进程，立即登记 disposer，再等待 `redis-cli ping` 成功。设置 `REDIS_URL` 时采用 external 模式：不管理外部进程，但仍须在场景前健康检查，并为每个 run 创建、登记和清理唯一 key 前缀。两种模式都不得在 Redis 不可用时跳过 `recovery.server-restart` 或 `REQ-F037`；managed 进程退出、前缀清理或健康检查失败都合并进根命令退出结果。CI 的 job-scoped service 使用 external 模式，本地开发和 CI 外 soak 默认使用 managed 模式。

目录生命周期严格分离：run-scoped 不可变扩展副本、profile、socket 和媒体临时文件位于 `.tmp/e2e-runtime/<runId>/`，根测试命令返回前必须清理；待上传材料位于 `.tmp/e2e-artifacts/<runId>/`，根命令只完成定稿并返回其路径，CI 在 `upload-artifact` 完成后另行清理。两类删除都必须校验精确 runId 路径。

### 4.2 Extension build fixture

- 复用 [buildExtension](../../bench/lib/playback-browser.mjs) 的隔离构建方式。将生产构建脚本、源码与资源复制到本轮独占的临时目录，在该目录执行 `extension/scripts/build.mjs`。把基准专用的 `driver.html` 留给基准入口，浏览器 E2E 使用未经驱动页修改的产物。
- Firefox 目标同样在本轮目录执行生产构建，从该目录的 `extension/dist-firefox` 生成临时 XPI。
- 确定性测试构建通过项目已有的 `BILI_SYNCPLAY_DEFAULT_SERVER_URL` 构建参数指向本次 bootstrap sink；fixture 必须在副本 manifest/脚本中校验该值绑定当前 runId，发布构建流程和仓库默认值不因此改变。
- fixture 在启动前检查 manifest 目标形态：Chromium 必须是 `background.service_worker`，Firefox 必须是 `background.scripts`。
- 构建和校验完成前不启动浏览器。两个并发运行使用独立目录，禁止清空或写入开发者的 `extension/dist*`。重启 background 前后核对扩展文件哈希和各自的连接地址。
- 不缓存跨 commit 的 build 输出；CI artifact 复用时必须同时绑定 commit SHA、目标浏览器和构建参数，复用后仍复制到 run-scoped 目录。
- 扩展 ID 默认从启动后的 worker/page 发现，不要求把私钥或商店签名密钥放入 E2E。

### 4.3 Server runtime fixture

第一阶段直接导入 `createSyncServer` 创建内存模式实例，而不是另起一个难以观测的 shell daemon。server runtime fixture 是 bootstrap sink 的唯一所有者，并提供两阶段接口：`prepare()` 在浏览器启动前建立 sink、可选临时证书及 profile 信任描述，`start(allowedOrigins)` 在浏览器 Origin 发现后才启动后端和可选 TLS facade。真实同步握手确认后，coordinator 调用幂等的 `closeBootstrapSink()`，它只关闭 sink；最终幂等的 `close()` 按逆序关闭仍存活的 sink、TLS facade 和同步后端，因此启动中途失败也不要求调用方复制清理逻辑：

- 使用真实 HTTP/WebSocket handler、消息校验和 room service。
- `allowedOrigins` 精确来自本次浏览器上下文。
- E2E-004 的 M0 spike 和 admin-ui 场景都向 `createSyncServer` 传入 run-scoped 测试管理员配置，session/event/audit store 均使用内存 provider；用户名、密码、密码哈希和 session secret 在测试进程内生成且不写文件。fixture 使用发现后已加入 `allowedOrigins` 的扩展 Origin 调用真实 `POST /api/admin/auth/login`，从成功响应中仅在内存保存 bearer token，再以 `Authorization: Bearer` 调用房间列表和详情；缺少或伪造 token 的同一路径必须返回 401，凭据和 token 不进入日志或 artifact。
- 监听回环地址和随机端口。
- 为 `popup.server-url.save-wss` 提供可选的受管 TLS facade：使用本次 run 生成的临时 CA，以及 SAN 只包含 `wssUrl` 实际回环主机名/IP 的叶证书终止 HTTPS/WSS，只允许代理到同一 fixture 的随机回环端口；普通 HTTPS 请求必须转发 `/api/connection-check` 和 `/` 并保留 Origin/CORS 语义，WebSocket upgrade 转发到同一后端。CA 信任限制在隔离浏览器 profile 的生命周期内；不得修改系统信任库、关闭全局证书校验或借用公网 WSS。fixture 暴露 `wssUrl`，并验证浏览器实际依次完成 HTTPS 预检、TLS、WebSocket 和同步协议握手；SAN 不匹配、错误 CA、错误目标或 profile 外连接必须失败。
- `closeBootstrapSink()` 返回前必须等待 sink 端口可重新绑定，同时保持同步后端和可选 TLS facade 可用；`close()` 在任何阶段均可安全调用，并汇总各资源的关闭失败。
- 结构化日志写入本次 artifact 目录并同步进入内存 ring buffer，供失败摘要使用。

普通场景默认使用上述内存实例。两个恢复场景有额外的隔离要求。

- `recovery.browser-offline-online` 为目标客户端分配独立的透明回环代理。设置离线后确认旧 WebSocket 实际关闭，必要时切断存量连接并阻止新连接。保留另一端在线，观察重连失败和退避后再解除阻断，验证同一成员建立了新连接。不能只读 `navigator.onLine`。
- `recovery.server-restart` 在独立子进程运行同步服务。等待优雅关闭及原进程退出，在原地址以新 PID 复用同一 Redis 实例、房间和运行时前缀。比较重启前后的成员 ID、连接会话 ID 和新房间快照。该用例不要求启动第二个并行节点。

另为 `REQ-F037` 增加隔离的 Redis 双节点模式。

- 每次运行使用唯一 Redis key 前缀，两个 server/runtime store 节点共享 Redis 和事件总线；存活浏览器客户端与随后离线节点上的成员位于同一房间。
- 通过可控租约让后一节点离线，由 reaper 清理其会话；事件总线故障注入只拒收首次清理通告 `room_state_updated`，此后不再执行任何房间操作。
- 下一次 sweep 即使已经找不到离线节点或该房间，也必须在提前返回前重试保留记录；最终只通过这条重试让存活客户端移除幽灵成员并刷新分享所有者。
- 负向控制临时停用保留记录重试后必须稳定失败，以证明用例不是被后续房间广播意外治愈。

进程入口和系统信号继续由专项测试负责。浏览器重启场景仅控制测试子进程的生命周期，使用生产 `createSyncServer` 和 `close()`。

### 4.4 Browser client fixture

每个客户端暴露窄接口：

```ts
interface BrowserClient {
  role: "owner" | "member";
  extensionId: string;
  origin: string;
  openBilibili(url: string): Promise<BilibiliPage>;
  openPopup(): Promise<PopupPage>;
  terminateBackground(): Promise<void>;
  setOffline(offline: boolean): Promise<void>;
  snapshot(): Promise<ClientSnapshot>;
  close(): Promise<void>;
}
```

fixture 不暴露 extension store 的任意写接口。`snapshot()` 只读取用户可观察状态和诊断字段，并明确标注每个采样值属于哪个本地时钟。

#### 本地可行性记录

在主干 `7e43f0f` 的 WSL 环境下，用 Node 22.22.2、Playwright Core 1.63.0 和无头 Chromium 153.0.8010.12 做了双端探针。通过生产构建加载扩展，拦截普通视频页并提供静音 WebM，未放宽自动播放策略。

- 从运行中的 worker 打开 action popup 后，单独等待 Playwright 的 `page` 事件超时。通过 CDP 找到实际 popup 目标，并用鼠标和键盘输入完成设置、建房、入房、分享和双向控制。邀请串取自 popup 表单，复制按钮仅验证成功反馈，剪贴板读回仍待验证。
- 用真实全屏按钮进出全屏，确认分享按钮卸载和恢复、退出后浮层可打开、两次新 toast 的挂载位置正确。
- 验证了刷新、关闭后手动重开、Redis 保留状态的新进程重启和单端离线恢复。单用 `setOffline(true)` 后 10 秒内未观察到旧连接断开。配合代理切断旧连接后观察到了失败重试、原身份恢复及新的跨端控制。

以上是手工运行的可行性记录。未覆盖有声音轨的拒播对照、冷启动归因、WSS、其他浏览器和重复稳定性验收，不计入操作覆盖率。

### 4.5 Page models

Page model 只封装稳定交互，不承担业务判定：

- `PopupPage`：服务器地址、房间表单、邀请、成员、共享视频卡片、设置和日志；通过真实高级信息 summary 分别暴露 open/close 操作，close 必须断言服务器地址、页内按钮设置和日志内容重新隐藏。服务器地址 adapter 把普通 `ws://` / `wss://` 保存、空白值回退默认地址、首尾空格裁剪、非法值和入房后换址重连作为独立操作，两个调整操作分别核验输入框回填值及包含该值的“已调整”反馈。实例记录它来自 action popup 还是普通扩展页，活动-tab-dependent 操作拒绝在普通扩展页实例上执行。
- `BilibiliPage`：视频元素、页面身份、可见 toast、页内分享按钮、导航、真实键盘长按/释放和 fixture 控制面。
- `AdminPage`：登录与已有 token 的身份恢复重试；通过真实侧栏菜单分别导航到 overview、rooms、events、audit、config、announcement，并核验 path、页头标题、唯一选中项和目标页面内容；处理房间选择、详情、每种单项/批量治理确认框的确认与取消，以及批量结果框关闭。取消和结果关闭 helper 必须点击真实按钮并观测稳定窗口内没有治理请求，不能直接调用 React 回调或移除 DOM。
- `AnnouncementPage` 封装发布、替换确认框和撤回原因框。固定轮询和点击刷新分开观测，另一个管理会话触发更新。扩展侧用独立成员验证通知与警告的显示范围、关闭记忆、换 ID、撤回和失效。

业务断言放在 oracle；例如 `PopupPage.shareCurrentVideo()` 只点击并处理 confirm，是否同步成功由 room/playback oracle 判断。

### 4.6 Oracles

#### Room oracle

聚合两端 popup、共享视频 URL、成员列表和必要的 admin API 结果，验证：

- 房间码和成员身份一致。
- 共享 URL 经规范化后相等。
- 所有者变更由完整房间态最终收敛，而非只看成员增量；故障注入可拒收首次归属重同步 `room_state_updated`，并验证无需后续房间操作或页面刷新，重试轨迹仍会送达当前完整房间态。
- reaper 清理离线节点后，客户端的幽灵成员和陈旧所有者必须由保留记录重试收敛；首次通告失败后不得借助后续用户操作或页面刷新触发新的房间广播。
- 管理动作被真实客户端观察。

#### Playback oracle

对两端在同一轮采样中分别读取：

```text
location URL / resolved video identity
currentTime / paused / ended / readyState / playbackRate
performance.now() / sample sequence
```

判定只比较同一客户端本地经过时长，或比较近同时采样的两个播放器状态；绝不计算 `serverTime - localNow`。统一策略模块定义：

- 状态收敛等待上限。
- paused/seek 静态位置容差。
- playing 动态位置容差。
- 倍速容差。
- 采样间隔和连续稳定次数。

具体数值由 Phase 0 结合当前 `playback-reconcile.ts` 阈值和 Windows 实测校准，未经基线数据不在本文拍脑袋固定。

#### 弱网与协议 v6

复用 [weak-link.mjs](../../bench/lib/weak-link.mjs) 的保序调度和模拟时钟，以及 [playback-measurement.mjs](../../bench/lib/playback-measurement.mjs) 的采样与连续恢复判定。保留基准的独立入口。浏览器 E2E 需要以下额外约束。

1. 代理只连接本轮后端，保留两个浏览器各自的真实 Origin，透明转发预检、握手和关闭原因。现有基准的固定上游 Origin、`/a`、`/b` 路径和直发消息驱动不能充当这条证据。
2. 正常网络先建立基线，再注入单次延迟、积压、持续延迟或抖动。另将两种角色的四项控制与持续延迟组合，分别命中实际操作帧。记录注入方向、连接、消息序号、偏差分布和恢复窗口。播放须持续推进，暂停须保持静止。主动 seek 的瞬时位置差单列，不能当成持续偏差。
3. 依照[计时不变量](../reference/invariants.zh-CN.md)比较同一连接的 `relayElapsedMs` 间隔、扣除 `playbackAgeMs` 的本地到达间隔和按基础倍速折算的媒体进度。校时只改测试服务的墙钟。新连接首帧不得沿用旧连接的传输间隔，缓存重读不算新样本。v5/v6 字段兼容性仍由 WebSocket 测试负责。
4. 对恢复超时、未命中注入、超出经校准的偏差或纠偏频率预算判失败。核对反向更新和状态翻转，区分一次操作产生的多个媒体事件与重复发往房间的指令。基准的连续 2 秒、450 ms 只作恢复指标的初始参考，不能用它替代暂停、跳转和倍速的独立阈值。

长按快进 oracle 先通过真实房间状态制造一个尚未结束的 rate-only soft apply 会话，再由页面夹具响应真实 ArrowRight hold/release。采样须同时证明四件事：发起端确实短暂进入 3×；该手势触发并被服务端接受的快照仍携带按住前的房间基础倍速；接收端在基础倍速下跟进发起端超出普通播放推进量的位置；释放后双方在稳定窗口内保持同一基础倍速。永久倍速操作、直接写 `HTMLVideoElement` 或只看最终倍率均不能替代这些证据。两个单因素负向对照分别把 ArrowRight 错认成永久倍速接管、以及让 ArrowRight 不刷新一般用户手势；前者只能因倍率污染失败，后者只能因位置跳跃未及时传播失败，夹具未进入 3× 或纠偏前置条件不成立不能算有效红灯。

跨时钟场景通过 E2E-only WSL launcher 使用现有 `ServerBootstrapDependencies.now` 注入点控制服务端逻辑墙钟，不修改 Windows 或 WSL 系统时钟，也不改变浏览器本地单调钟。每次正向实现或负向对照都创建全新的 server 进程、房间和浏览器 profiles：先固定注入 `+D`，直到 `sync:ping` 原始样本与 popup 已发布诊断值一致；随后在时长 `T` 内把偏移从 `+D` 线性降到 `0`，其中 `D >= max(5_000ms, 4 × playing 动态位置容差)`、`T >= 2 × CLOCK_SYNC_INTERVAL_MS` 且以毫秒计 `T > D`。因此注入时钟以 `1 - D/T` 的正速率前进，取整后的服务端时间与播放版本也不得倒退，但滤波后的 `clockOffsetMs` 会落后于当前原始钟差。runner 必须从每次 pong 的原始 out/in 分量和 popup 值证明两者之差至少大于 playing 动态位置容差，并在这个滞后窗口让 owner 连续产生新的 playing 快照；未形成该滞后、任一版本时间倒退或诊断缺失都属于夹具失败。正确实现只用本地单调到达锚点，须持续进入稳定窗口；负向对照仅临时在当前代码中恢复 `estimatedServerNow = localNow + clockOffsetMs` 再减 `playback.serverTime` 的 #210 前位置补偿，必须因滞后的估计持续过度外推而越过容差。进程终身固定的 `+D`/`-D` 会让偏移同时进入估计值与快照时间而抵消，不能作为这项负向对照。

M3 第二批在每个 profile 前单独放置本地 HTTP/WS 代理，记录实际下行发送时刻和播放字段。持续播放使用基准的连续 2 秒恢复计算，另检查 650 ms 稳定窗口和目标倍速。长时间测试允许间隔至少 1800 ms、保持基础倍速且不带显式控制意图的播放心跳。主动操作以匹配发起者和序号的服务端回包为准。恢复通信后继续排空已排队的帧，防止后来的消息抢先到达。

#### Stability oracle

在一次用户操作完成后的观察窗口内统计：

- 服务端收到的 `playback:update` 与下发的 `room:state` 分开统计。
- 同一连接内各 actor 的 seq 是否按预期推进，排除重播的同一快照。
- 是否出现状态来回翻转。
- 是否有未处理页面错误、worker 崩溃或连接泄漏。

它用于发现“结果看似正确但发生回声风暴”的假通过。消息上限按操作类型集中配置。

### 4.7 Artifact collector

拟议输出：

```text
.tmp/e2e-artifacts/<runId>/
  metadata.json
  summary.md
  server.ndjson
  owner/
    steps.ndjson
    trace.zip          # 仅无凭据场景存在
    console.ndjson
    final.masked.png
    playback-samples.json
  member/
    ...
  admin/
    steps.ndjson
    console.ndjson
    final.masked.png
  firefox-owner/
    geckodriver.log
    webdriver.ndjson
    console.ndjson
    event-page.ndjson
    final.masked.png
    network.ndjson  # 仅在 BiDi 网络能力可用时
```

采集策略在场景启动前由敏感能力 tag 决定。无凭据的 Chromium/Playwright 上下文产出 `trace.zip`；凡会创建、复制、展示或输入邀请串、token、密码或 cookie 的场景（包括 P0 建房/入房、管理员登录和真实账号场景），都从上下文启动时关闭原始 trace/HAR/网络正文，改用页面步骤、脱敏 console、播放器采样、遮罩截图和服务端事件作为等价诊断。第一阶段不把事后清洗 Playwright DOM snapshot 或内嵌截图视为可靠边界，也不先捕获再因扫描失败丢掉关键诊断。Firefox/Selenium 不伪造 Playwright trace，而产出 geckodriver/Marionette、经过清洗的 WebDriver 事件、console、event page 和遮罩后的截图，并只在 BiDi 网络事件能去除敏感头、cookie 和正文时追加它们。

artifact collector 维护两层防线：采集时按字段 allowlist 丢弃 `Authorization`、`Cookie`、请求/响应正文和敏感 DOM 区域，并验证带敏感能力 tag 的场景没有启动 trace/HAR；定稿时用本次运行登记的所有 token、密码、cookie、邀请串及通用秘密模式扫描文本和解包后的归档内容。正常敏感流程应靠采集模式留下安全的等价诊断；若扫描仍命中秘密，说明 collector 或 adapter 违反边界。任一文件无法解析、无法可靠清洗或命中秘密时，不进入上传清单；collector 生成不含秘密的失败摘要并使 job 失败。扫描器自身必须有包含 trace.zip、HAR、WebDriver 日志和截图遮罩的正负测试。

CI 无论成功或失败都上传已通过扫描的 `metadata.json` 和摘要；trace、截图、详细日志默认只在失败时上传，以控制存储量。运行时清理在 artifact 定稿后执行，但不得删除 artifact 暂存根；CI 上传完成后再由独立步骤删除该根。两者都只能删除已验证属于本次 runId 的明确路径。

## 5. 确定性场景设计

### 5.1 P0 smoke

单条场景完成最小完整旅程：

1. owner 打开普通视频夹具。
2. owner popup 点击高级信息 summary 打开面板，保存随机服务端地址，点击同一 summary 关闭并确认内部内容隐藏，再创建房间。
3. 从剪贴板读取邀请串。
4. member popup 同样打开高级信息面板，保存与 owner 相同的随机服务端地址并关闭面板，再输入邀请串加入。
5. owner 分享当前视频。
6. member 自动打开共享视频。
7. 在没有任何 fixture 直接 `play()` 或伪造用户激活的前提下，先断言 owner/member 媒体均从解析起保持静音，再由 owner 依次 play、seek、修改倍速、pause。
8. 每步用 playback oracle 等待收敛，并用 stability oracle 排除回声风暴。
9. member 离房，owner 观察成员消失。
10. 关闭两个浏览器和服务端，验证无遗留资源。

这条场景的时间目标为 5 分钟。它只覆盖 P0 中的主流程，完整 P0 还需要 M3 的各页面、反向控制和生命周期用例。

[运行器](../../packages/e2e/src/smoke-run.ts)默认执行两个独立场景。每次操作分别记录发起端、接收端、服务器或稳定窗口证据，具体组合由需求表确定。动作前后通过扩展 worker 上的只读日志断点采集播放快照的必要字段，不记录完整消息。主动控制还要找到相同 actor 和 seq 的接收端广播。

- 主流程用真实按钮改变播放器，核对位置、速率和状态。连续稳定 650 ms，采样跨度不超过 90 ms，样本间隔不超过 240 ms。跳转须在 3 秒内前进至少 4 秒并收敛，防止自然播放掩盖丢失的 5 秒快进。其他操作最多等待 9 秒。
- 迟到成员的初始快照需单独观察。房主正常播放至 1.5 倍速后，只在本地服务端暂缓读取唯一旧连接的上行更新，避免下一次心跳覆盖被测快照。测试服务用固定纪元加单调经过时长计时，避免宿主校时缩短或延长快照年龄。入房后比较服务端保留的 actor、seq、位置和倍速，与成员首个播放快照逐项匹配。接收端目标位置由 `playbackAgeMs` 和记录接收后经过的单调时长共同计算，始终与真实房主的播放位置对照。
- 旧弹窗在自动开页后可能关闭。先观察新标签页导航到约定 URL，再打开新的成员弹窗核实入房。此场景不能仅凭服务端已经收到加入消息判通过。

### 5.2 分域场景

- Popup：输入、确认框、剪贴板、pending/错误和设置持久化、冷启动与初始化错误。
- Playback：双向控制、弱网收敛、v6 计时、每种媒体事件、软追赶、hard seek、缓冲和 ended；独立有声变体在默认自动播放策略下验证远端 `play()` rejection 及诊断链路，主同步场景则用初始静音媒体确定性穿过同一生产调用路径。
- Navigation：九类路由、多 P、festival 快照、自动连播、非共享本地浏览和连续导航竞态。
- Lifecycle：service worker 终止、离线/在线、服务端重启、tab reload/close、浏览器退出。四个 `REQ-F033` 操作使用不可互换的 oracle：先证实原连接断开且发生失败重试，恢复在线后必须自动重连并复用原成员身份；服务端重启固定使用同一 run 的 Redis room/runtime store，进程恢复后必须以原身份重新加入并取得新鲜房间态（memory store 丢失后的 `room_not_found` 只属于另行标记的负向诊断，不能满足该键）；tab reload 必须由新 content 文档重新绑定标准化共享 URL、hydrate 当前房间态并完成重载后的跨端播放；shared tab close 必须先观察 source-tab binding 清除、房间/共享视频/身份保留且稳定窗口内不自动建 tab，再经真实 popup“打开共享视频”动作重新打开/认领并恢复同步。断网或停服窗口内的暂时性重试反馈可以记录，但恢复完成时必须清除；其余终态错误都使相应操作失败。
- Ownership/concurrency：晚加入、近同时操作、成员断连、所有者转移、房间切换，以及首次归属重同步或 runtime index reaper 清理通告被事件总线拒收后的独立重试收敛。
- Admin：真实扩展客户端配合后台治理和公告生命周期，房间列表覆盖人数排序；五个单项和两个批量治理对话框逐一验证确认/取消，批量结果框验证关闭，房间表格验证选择与清空选择。

同一行为的细粒度边界继续放在单元测试中；浏览器 E2E 只保留能穿过多个运行时边界、且替身无法证明的代表场景。

## 6. 状态模型

第二阶段引入有界模型生成，不直接随机点击：

```text
Connection = invalid-url | disconnected | connecting | connected
Room       = idle | entering | joined | leaving
Page       = none | shared | non-shared | navigating
Playback   = absent | paused | playing | buffering | ended
Ownership  = none | owner | peer
```

操作带前置条件和预期后置条件。例如 `share-current-video` 只在 `Page != none` 时生成；`leave-room` 后必须等待 `Room = idle` 才生成下一次 join。每条生成序列：

- 固定最大步数和运行预算。
- 记录 seed、每步输入和每步观测。
- 失败可用相同 seed 重放。
- 对重要状态边使用显式覆盖计数，而不是用代码覆盖率替代行为覆盖率。

## 7. CI 与实机拓扑

### 7.1 GitHub 托管 PR job

完整门禁使用 `browser-e2e`。M2 引入的独立 `browser-e2e-smoke` 已在 [E2E-506 切换验证](../reference/browser-e2e-gate.zh-CN.md)后移除。

- Ubuntu GitHub-hosted runner。
- `npm ci` 后安装与锁定版本匹配的 Playwright Chromium。
- 最终 `browser-e2e` 在同一 job 内通过 GitHub Actions service 启动锁定版本的 Redis，并配置 `redis-cli ping` 健康检查；不得依赖并行 `redis-integration` job 的 service。健康后才把 job-scoped `REDIS_URL` 传给 run coordinator，由 coordinator 为 `recovery.server-restart` 和 `REQ-F037` 分别分配、登记并清理独立的 key 前缀；service 容器由 Actions 随 job 回收。Redis 启动、健康检查、连接或前缀清理失败都使 job 非零。只覆盖 M2 的非 required `browser-e2e-smoke` 可以不启动 Redis。
- 构建 protocol、server、extension、admin-ui 和 e2e 类型。
- 先跑 P0 smoke；失败则完成清理和安全扫描后上传诊断材料，不继续跑长矩阵。
- smoke 通过后运行确定性分域场景和 admin-ui 真实客户端治理场景。
- 与现有 `verify` 并行，最终都作为 branch protection required checks。
- E2E-207 必须在 M2 接入 `browser-e2e-smoke`，以非 required 信号取得 GitHub-hosted P0 实测；E2E-501 在 M3/M4 完成后先让 non-required 的 `browser-e2e` 与它并存。只有需求—场景追踪检查和 100 轮稳定性基线全部完成，且权威表中的每个 P0/P1 展开操作键、断言策略、必要断言键及必要断言类别都有实际执行证据后，E2E-506 才能把 `browser-e2e` 设为 required 并停用阶段性 smoke。两个 job 不复用检查上下文。
- E2E-501 的 GitHub-hosted 单轮实测和 E2E-504 的 100 轮分布必须在 E2E-506 前共同关闭 `REQ-N001` 的当前 10 分钟目标。未达到时先优化；若证据表明目标必须调整，则先在需求规格中提交有依据的新预算并取得评审同意，不能只记录一个更慢的数字后照常提升 required check。
- 稳定性基线执行拟设为 required 的完整 `browser-e2e` 命令 100 次，逐域记录 P0、P1 和 admin-ui harness failure；只重复 P0 smoke 不能证明完整门禁可用。
- `docs/design/automated-real-browser-testing-requirements.zh-CN.md` 承载第 5.1 节权威操作/策略映射，不属于可跳过的纯文档：该文件有改动时必须运行完整 `browser-e2e` 和规格—catalog 漂移检查。其他文档/翻译是否跳过由经过表驱动测试的路径分类器决定，未知路径默认运行。
- M1 先落地追踪基础设施：把需求规格第 5.1 节展开为机器可读 operation catalog；每项包含唯一 `operationKey`、所属 `requirementId`、priority、与权威表一致的独立 `assertionPolicy`、非空 `requiredAssertionKeys`、断言键到类别的固定映射和 `requiredAssertionCategories`。策略表达式必须让每个展开键恰好匹配一次；校验器不能从断言类别反推操作是否跨端。证据类别拆为发起端用户可见、真实接收端结果、服务端结果和稳定窗口；`local-stable` 必须包含发起端可见结果和稳定窗口，`server-observed-visible` 必须包含重启后的发起端可见结果、服务端结果和稳定窗口，`peer-sync` 必须包含真实接收端结果及另外一类，`peer-sync-strict` 必须同时包含发起端、真实接收端和稳定窗口，`server-result` 不得补 `peer-result` 的缺口。共享 helper 在每个 catalog 操作实例开始时分配本次尝试内唯一的 `operationExecutionId`，覆盖真实用户动作、自动加载/刷新、生命周期事件和 runner 驱动的后台终止、浏览器退出、reaper 等非手势操作；每条运行证据携带 `runId`、`scenarioId`、`attemptId`、`operationExecutionId`、本次尝试内唯一的 `evidenceId`、完全展开的 `operationKey`、`assertionKey`、requirement ID、断言类别、结果和时间。门禁以 `(runId, scenarioId, attemptId, operationExecutionId, operationKey)` 为执行组，对组内实际通过证据分别计算必需断言键和必要类别集合差，并校验证据类别等于 catalog 中该断言键的类别；只有至少一个执行组同时满足该操作的全部要求才计覆盖，不能跨执行组、场景或重试求并集。catalog 内重复键、把同一 `operationExecutionId` 分配给两个不同的 catalog 操作实例、同一次尝试内重复 `evidenceId`、未知键、花括号/通配键、策略或类别错配、空测试、未执行断言及只声明 ID 的场景都失败。不同场景或尝试可各自完整核验同一操作：报告保留全部执行组；首次失败或 skip 仍由测试运行器独立使 job 失败，不能被后续完整执行组覆盖。

以下两条根命令分别运行冒烟和完整矩阵。

```bash
npm run test:e2e:browser:smoke
npm run test:e2e:browser
```

### 7.2 受保护 Windows runner

拟议标签：`self-hosted,windows,x64,bili-syncplay-e2e`，并强制最大并发为 1。

- 只响应 `main` 定时任务、tag/release 或维护者批准的手动 dispatch。
- 不直接执行外部 fork PR 的代码。
- 使用专用低权限 Windows 用户、独立浏览器安装和独立工作目录。
- 每次运行创建新 profile；Bilibili 登录态如确有需要，从凭据库复制到临时 profile，用后销毁。
- WSL 场景由 Windows 编排器调用固定、受控的 WSL 入口启动当前 SHA 的 server 构建；不得使用维护者正在开发的工作树。
- 跨时钟场景由 E2E-only WSL launcher 导入当前构建的生产 bootstrap，并仅通过 `ServerBootstrapDependencies.now` 控制服务端逻辑墙钟；正向实现和负向对照各自启动全新的 server 进程、房间和浏览器 profiles，先在固定 `+D` 下等待校时稳定，再以 `T >= 2 × CLOCK_SYNC_INTERVAL_MS`、且以毫秒计 `T > D` 的线性漂移把偏移降至 `0`，其中 `D >= max(5_000ms, 4 × playing 动态位置容差)`。全程不得修改宿主机或 WSL 系统时钟；注入后的时间和版本不得倒退，测试结束后注入随对应进程退出。

GitHub 明确说明持久化 self-hosted runner 可能被不可信 workflow 持久化攻陷；公开仓库必须把可信 SHA 和 runner 隔离作为设计前提。参考：[GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)。

### 7.3 真实站点 canary

真实站点场景与确定性场景使用不同 project/tag，例如 `@live-site`：

- 低频串行运行，不做并发抓取。
- 公开页面优先；登录场景不自动处理验证码。
- 首先验证页面可访问和 fixture 外部前置条件，再执行扩展断言。
- 结果分成 `passed`、`product-failed`、`external-blocked` 三态。
- `external-blocked` 不等于通过；连续两次或超过 24 小时无有效结果时告警。

## 8. 浏览器矩阵

| 能力                               | Chromium fixture | Chrome stable | Edge stable  | Firefox stable  | 真实 Bilibili |
| ---------------------------------- | ---------------- | ------------- | ------------ | --------------- | ------------- |
| 每 PR 双客户端全链路               | 全量             | 否            | 否           | 否              | 否            |
| popup 核心操作                     | 全量             | smoke         | smoke        | smoke           | smoke         |
| 九类页面 route contract            | 全量             | 普通页 smoke  | 普通页 smoke | 普通页 smoke    | 公开页 canary |
| 播放/暂停/seek/倍速                | 全量             | smoke         | smoke        | smoke           | smoke         |
| service worker/event page 生命周期 | 全量 SW          | 启动 smoke    | 启动 smoke   | event page 启动 | 不单独依赖    |
| WSL/Windows 跨时钟                 | 否               | 全量核心      | 可选         | 可选            | 否            |
| 管理后台                           | 全量 Chromium    | 不重复        | 不重复       | 不重复          | 不依赖        |

“全量”指需求中的有界操作目录，不表示穷举全部序列。

## 9. 失败分类

| 分类     | 例子                                            | 处理                                                         |
| -------- | ----------------------------------------------- | ------------------------------------------------------------ |
| Product  | 接收端未 pause、所有者错误、回声风暴            | 保持失败；新增或更新回归测试。                               |
| Harness  | selector 属于测试自身、临时端口冲突、清理器错误 | 修测试基础设施；计入稳定性指标。                             |
| Browser  | 浏览器崩溃、driver 不兼容                       | 保留版本与崩溃日志；确定性层仍失败，实机层可标基础设施阻塞。 |
| External | Bilibili 503、验证码、视频下架、地区限制        | `external-blocked`；不伪装成产品通过。                       |
| Runner   | 机器离线、磁盘满、凭据不可读                    | infrastructure failure；告警维护者。                         |

自动重跑不得抹掉首次分类。允许一次带相同 seed 的诊断重跑，并在摘要中同时展示两次结果。

## 10. 备选方案及拒绝理由

### 只扩充现有 Node E2E

不能验证 manifest 注入、service worker 生命周期、`chrome.runtime`、活动 tab、真实 video 事件和 Bilibili DOM，因此保留为快速协议 smoke，但不足以满足需求。

### 每个 PR 直接访问真实 Bilibili

会把 A/B 页面、登录、CDN、风控和地区限制变成合并门禁，无法区分产品回归与外部波动，因此只用于 canary。

### 只在一台浏览器开两个 tab

两个 tab 共享 extension background、storage 和 socket，无法表示两个用户，也会掩盖成员身份、重连和广播问题，因此必须使用两个 persistent profile。

### 用内部 store/API 直接设置状态

虽然更快，但会绕过 popup/background/content 边界，重复现有单元测试的盲点，因此只允许读取有限诊断，不允许写状态。

### 用操作系统坐标全面驱动浏览器工具栏

对分辨率、缩放、浏览器主题和工具栏布局高度敏感。Chromium 确定性层优先调用 `chrome.action.openPopup()`；稳定版实机只保留一条必要的工具栏打开 smoke。与活动 tab 无关的 popup 行为才通过扩展页 URL 测试。

## 11. 开放问题与分阶段判定项

除第 8 项按其列出的后续门禁分阶段实测外，以下问题都必须在进入 M1 前通过可执行 spike 回答，答案记录到任务文档并更新本文。第 8 项在 Phase 0 只要求代表性样本和预算可行性，不能反过来要求尚不存在的 P0/完整套件给出实测结果：

1. 当前 Playwright/Chromium 版本下，route-fulfilled Bilibili 主文档是否稳定触发 manifest content script 和 page bridge。
2. `chrome.action.openPopup()` 能否在保持目标 tab 活动的情况下稳定取得 popup 目标，Playwright Page 与 CDP 适配器各自覆盖哪些环境；headless 与 headed 是否一致。
3. 两个 persistent profile 从同一构建目录加载时扩展 ID 是否一致；若不一致，服务端能否精确放行两个 Origin。
4. headless 模式是否稳定产生项目依赖的 video 事件；哪些场景必须用 headed + Xvfb。
5. 当前稳定版 Chrome/Edge 是否能用自动化加载当前 commit 的扩展；若只能验证已签名产物，实机 lane 应明确标成发布产物验证。
6. Firefox 临时 XPI 的内部 UUID、popup 打开和 event page 日志怎样稳定取得；profile 级代理或 DNS、临时 CA 和回环 HTTPS fixture 怎样在不访问公网、不修改系统 hosts/信任库的前提下稳定提供 Bilibili Origin。
7. paused/playing 的位置容差和消息风暴上限是多少，才能既符合当前产品策略又能抓住真实回归。
8. GitHub-hosted runner 上的预算分三次关闭：Phase 0 记录空白扩展、双 profile/握手和媒体代表场景的耗时、CPU、内存及 artifact 样本，证明 5/10 分钟目标没有明显不可行；E2E-207 在真实 P0 命令存在后记录 P0 实测并验证 5 分钟目标；E2E-501/504 在完整命令存在后记录全量套件单轮和 100 轮分布，并在 E2E-506 前验证当前 10 分钟目标。未达标时必须先优化，或基于实测修改需求预算并取得评审同意。不得把后两项当作 E2E-007/M0 的前置条件，也不得用 Phase 0 估算冒充最终实测。
9. Linux/WSL 本地 managed Redis 应锁定哪些 `redis-server` / `redis-cli` 版本，怎样取得它们并证明随机端口、关闭持久化、健康检查和进程回收在干净环境可重复。
10. E2E-only WSL launcher 能否通过 `ServerBootstrapDependencies.now` 在隔离的新 server/房间/profile 中先稳定校准固定正偏移，再用至少两个 `sync:ping` 周期、且以毫秒计漂移时长大于漂移总量的线性降偏移制造超过 playing 动态位置容差的“已发布估计落后于当前钟差”，同时让注入时间和所有服务端版本单调不减；同一方案在全新负向对照进程中能否稳定复现，且全程不修改任一系统时钟。
11. Chromium 隔离 profile 能否在不修改系统信任库、不关闭全局证书校验的前提下，仅信任本次 run 的临时 CA，并让扩展 background 通过受管 `wss://` facade 的 HTTPS `/api/connection-check`、`/` 预检后完成真实 TLS/WebSocket/同步协议握手；错误证书是否稳定失败。
12. 选定 Playwright/Chromium 版本能否通过浏览器调试协议主动终止已加入真实同步房间、且双方已绑定同一共享视频的目标 MV3 service worker，并由下一次真实 popup/content 生产事件恢复持久化房间会话、重连和跨端消息处理；如何记录 popup port、content 设置 hydration 等实际首事件并证明是它触发新 target，而非错误 target、未终止上下文、alarm、自动重试或测试侧重载扩展。

任一 Phase 0 spike 失败都应调整设计或缩小第一阶段范围，不得用重试和 `sleep` 把不确定性藏进硬门禁。第 8 项的 P0/全量实测未到对应里程碑不算 Phase 0 阻塞，但到 E2E-207、E2E-501/504 时必须分别关闭，不能只保留估算。

## M0 验证结果

以下编号对应第 11 节。基于 `2276628` 的生产代码，在 Ubuntu 24.04 / WSL、Node 22.22.2、Playwright 1.63.0 和 Chromium 153.0.8010.12 验证。[探针](../../bench/spike/run.mjs)使用隔离构建，保留现有弱网基准的独立入口。这里的记录取代第 4.4 节早期手工探针的能力边界。

### 扩展与播放器（1～4、7、12）

- 两个独立 persistent context 共享只读构建目录，实测扩展 ID 相同。服务端按发现的 Origin 去重放行。房主已入房时，成员仍显示空房表单和独立默认设置。成员从空白页加入，分享后自动打开目标视频。原生剪贴板读回的邀请串用于加入，报告不含邀请串。
- 在 headless 和独立 Xvfb 上都能触发 manifest 注入、页面桥接、分享按钮和媒体事件。普通扩展页验证初始化。依赖活动标签页的操作由静态扩展资源页发起 `chrome.action.openPopup()`，通过 CDP 捕获初始类型为 `other` 的目标，核实 POPUP 上下文及活动标签页，再分派输入事件。
- 通过生产包的 CDP 日志断点观测端口、状态查询和页面消息。终止前等待 popup 文档和唯一端口关闭。Chromium 复用 target ID，因此还要求目标暂时消失、旧执行上下文清空、新上下文 ID 不同。已入房时分别验证新 popup 的端口连接、页面重载的设置请求先于新上下文通知，随后核验房间查询成功、成员不变、会话替换和实际播放。时间为探针收到事件的本地时间。升级 Chromium 或调整生产脚本后须复核断点和事件时序。
- 首个用户动作前禁用调试求值的用户激活。默认使用从解析开始即静音的带音轨 WebM。有声对照仅在接收端隔离世界观察原生 `play()` 拒绝并重新抛给生产处理器，验证 `NotAllowedError`、生产日志和暂停结果。删除扩展目录、禁用扩展或移除初始静音分别使启动、注入、媒体前置条件失败。
- 采用播放误差 450 ms、暂停误差 150 ms、连续稳定 600 ms、单动作等待 10 秒的初始判据。一次无头实测在满足误差条件的 80 个样本上 P50/P95/P99 为 19/55/60 ms。全程 27 条服务端播放处理记录，含主动操作。建议以同长度正常流程 54 条作初步告警线。多次 seeking 可能源于一次操作，消息量与媒体事件应分别统计。M2 需按动作分桶，另用弱网基准校准恢复和纠偏预算。

### Windows 稳定版（5～6）

在 Windows 上对源码构建做一次性验证，浏览器均使用临时配置。M6 再接入自动巡检。

| 环境                  | 验证路径                                                                                             | 结论                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Chrome 159.0.8154.110 | Playwright 指向稳定版可执行文件，以 `--load-extension` 与 `--disable-extensions-except` 加载独立构建 | 无目标 worker 和页面注入。该路径不能作为源码门禁，保留签名产物验证待办 |
| Edge 159.0.4402.72    | 同样启动，先等扩展初始化，仅拦截 HTTPS 页面请求                                                      | 观察到 Bili SyncPlay worker、页面桥、分享按钮及 popup 表单             |
| Firefox 158.0.1       | Selenium 4.55.0、geckodriver 0.37.1、临时安装 Firefox XPI                                            | 两个目标域名都命中回环代理，验证页面桥、分享按钮、UUID 和 popup 表单   |

M6 补测（E2E-603）在 Windows Chrome 159.0.8154.113 上通过启动管道调用 `Extensions.loadUnpacked`，用 `Extensions.getExtensions` 核对隔离构建目录、扩展 ID 和启用状态，同时核对实际 worker 的 Origin。该路径验证当前提交的源码构建，签名发布包和受保护 Runner 仍需另验。见[本机检查步骤](../development.zh-CN.md#windows-本机浏览器检查)。

Firefox 仅在临时 profile 的 NSS 库信任测试 CA，由本地 HTTPS 代理处理 `www.bilibili.com` 和 `api.bilibili.com`，拒绝其他目的地和直连回退，保留证书校验。通过临时 profile 的 UUID 映射定位扩展页。普通 WebDriver 会拒绝导航到 `moz-extension:`。本次仅在隔离测试机的独立会话启用 [geckodriver 浏览器界面权限](https://firefox-source-docs.mozilla.org/testing/geckodriver/Flags.html#allow-system-access)验证该页，不能在日常浏览器或不可信任务上启用。事件页日志采集、工具栏弹窗和双端同步仍需 M6 验证。

### 预算、Redis、时钟与 TLS（8～11）

- 一轮本地无头样本中，空白启动与关闭约 0.26 秒，双端准备累计 2.08 秒，含媒体和清理共 10.40 秒。Node 编排进程 CPU 997 ms，峰值 RSS 220356 KiB，报告 1772 字节。CPU 和 RSS 不含浏览器子进程。时钟模式约 40 秒。[GitHub 托管探针](../../.github/workflows/browser-spike.yml)分模式输出相同字段。样本支持继续验证 5 分钟主流程预算，无法线性外推全量 10 分钟目标，分别由 E2E-207、501、504 实测。
- Ubuntu 24.04 使用 `redis-server` 与 `redis-cli` 7.0.15。验证临时回环端口、PING、RDB 与 AOF 关闭及退出。后续完整 CI 按 Redis 7 系列服务镜像单独配置。M0 的同步服务使用内存。
- `--clock` 给测试服务注入固定 +5 秒偏移，确认 popup 中的原始和已发布值一致后，在两个 ping 周期内连续归零。一次运行中估计滞后 3332 ms，期间采到 11 个播放版本，偏差 P95 为 18 ms。另在一次性源码副本中仅把 `compensateRoomState` 的本地单调时长替换成旧的跨时钟补偿，偏差 P95 达 3597 ms，因超出容差而失败。两组均在 WSL 完成，Windows 跨机组合留给 E2E-604。
- OpenSSL 生成每轮专用 CA 和仅含回环 IP 的服务证书。只在浏览器子进程私有 HOME 下用 certutil 导入，未受信配置和错误主机名分别须报证书错误。透明 TLS 转发保留 Origin 和两次预检。验证非法网页 Origin 返回 403，管理员登录后读取列表和详情，同一路径缺失或伪造凭据均返回 401。
