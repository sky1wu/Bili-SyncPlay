# 自动化实机测试：实施任务

**M5 已启用 `main` 的 `browser-e2e` 必需检查，冒烟场景在完整矩阵内先执行。** 参见[运行指南](../development.zh-CN.md#m5-完整浏览器检查)。

| 任务         | 已验证                                                                                                      | 后续工作                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| E2E-001      | 版本固定、空白启动、资源采样、Redis 回收                                                                    | M1 按设计 D3 建立私有 ESM workspace，tsconfig 继承根配置，使用 NodeNext、DOM 和 Node 类型，覆盖 src 与 test |
| E2E-002～004 | 双 profile、真实弹窗、媒体注入、WSS 和两次入房后唤醒                                                        | M1 提取可复用夹具                                                                                           |
| E2E-005      | 静音与拒播、播放收敛、时钟正负对照                                                                          | M2 校准逐操作消息上限和弱网预算                                                                             |
| E2E-006      | Windows 三种稳定版的本地加载实验                                                                            | Chrome 源码侧载未通过，Firefox 事件页诊断和双端矩阵留待 M6                                                  |
| E2E-007      | [托管运行](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/50761232903)五种模式通过，无头双端 12.14 秒 | M2、M5 继续校准实际预算                                                                                     |

| M1 任务      | 交付与验收                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| E2E-101～103 | 根类型检查包含测试，运行和产物目录分离，两种扩展构建按运行 ID、目标、版本与摘要校验                                           |
| E2E-104～107 | 复用 M0 两阶段服务和浏览器适配，真实 action popup 建房及唤醒，11 个页面样例、视频重建和 SPA 切换                              |
| E2E-108～109 | `trace` 与 `clients` 两个自测场景。敏感场景禁用原始 trace，验证截图遮罩、日志取舍和归档扫描。上传和真实产品失败归档在 M5 验收 |
| E2E-110      | 默认临时 Redis 7，显式外部实例只清本轮前缀。自测的同步房间仍在内存中，业务持久化及双节点测试在 M3                             |
| E2E-111      | 从需求 §5.1 展开目录，检查执行组、证据和缺项。M1 自测核验建房，M2 新增双端操作，完整矩阵留待 M3～M4                           |
| M2 任务      | 交付与验收                                                                                                                    |
| ---          | ---                                                                                                                           |
| E2E-201～203 | 两端 popup 对照管理 API，近同时采样真实视频。检查收敛、回声、重复序号、消息风暴和状态翻转                                     |
| E2E-204      | `journey` 从双方配置服务地址到成员离房，单轮 9 个操作键                                                                       |
| E2E-205      | 临时副本分别中断分享、暂停、跳转和离房通知，均在对应步骤失败。独立 `audible` 对照观察原生拒播                                 |
| E2E-206      | `late-join` 在 1.5 倍速播放中加入，单轮 5 个操作键。忽略补龄或漏乘倍速均导致收敛断言失败                                      |
| E2E-207      | 仓库根命令及独立 CI 任务，按扫描通过的逐文件清单上传。两条默认流程合计 11 个不同操作键                                        |

**基线：`7e43f0f`（#335）。** 任务中的拟议目录和命令只有在对应任务完成后才存在，不能把本文当作当前可运行的操作手册。

相关文档：

- [需求规格](./automated-real-browser-testing-requirements.zh-CN.md)
- [技术设计](./automated-real-browser-testing-design.zh-CN.md)

## 1. 执行原则

1. 按里程碑拆成小 PR；前一 PR 合并后再开始有重叠文件的下一块。
2. Phase 0 的高风险假设必须先用可执行 spike 证明，再建立长期框架。
3. 每个流程类产物必须从仓库根目录按真实使用顺序端到端执行，不能只验证单个 helper。
4. 每条产品回归测试必须证明缺少对应实现时会失败；用独立 worktree、临时提交或文件备份进行判别力验证，禁止用 `git restore`/`git checkout <file>` 覆盖用户修改。
5. 第一阶段不修改同步协议；若后续确需协议观测字段，必须另开设计和 PR，按协议版本清单执行。
6. 实机和真实站点能力未准备好时，不得降低确定性 Chromium 门禁的范围来迁就它们。

## 2. 里程碑和依赖

```text
M0 技术可行性
  └─ M1 E2E workspace 与基础设施
       └─ M2 P0 双客户端 smoke
            ├─ M3 操作与页面矩阵
            └─ M4 管理后台 E2E
M3 + M4
  └─ M5 CI 硬门禁
       └─ M6 Windows / Firefox / 真实站点
            └─ M7 状态模型与长期治理
```

M3 和 M4 可在 M2 合并后并行开发，但会同时修改 `packages/e2e` 公共 fixture 时应分支协调，避免一个大 PR 混入两套行为。M2 完成后可以先运行非 required smoke；M5 必须等 M3、M4 全部合并，不能让范围不完整的阶段性 smoke 冒充需求规格第 8 节定义的 PR 硬门禁。

## 3. 建议 PR 切分

| PR    | 范围                                                                         | 明确不包含                 |
| ----- | ---------------------------------------------------------------------------- | -------------------------- |
| PR 1  | Phase 0 spike 结果、依赖选型和已验证设计修订                                 | 全操作矩阵、Windows runner |
| PR 2  | `packages/e2e`、资源生命周期、操作覆盖基础设施、页面夹具、最小扩展启动测试   | 双客户端房间旅程           |
| PR 3  | P0 双客户端 create/join/share/play/seek/rate/pause/leave                     | 页面全矩阵、管理后台       |
| PR 4  | Popup 与九类页面/导航场景                                                    | 生命周期故障、管理后台     |
| PR 5  | 双向播放、弱网、缓冲、回声、并发、重连、所有权和 reaper 故障场景             | CI required check          |
| PR 6  | 管理后台真实客户端治理与公告 E2E                                             | Windows/Firefox            |
| PR 7  | GitHub-hosted `browser-e2e`、artifact、追踪、完整套件 soak 与 required check | 真实 Bilibili              |
| PR 8  | 受保护 Windows runner、Chrome/Edge、WSL 跨时钟                               | Firefox、登录账号          |
| PR 9  | Firefox WebDriver/XPI smoke                                                  | 真实站点                   |
| PR 10 | 真实站点 canary、三态结果、告警和发布门禁                                    | 无界随机测试               |
| PR 11 | 有界状态模型、fixture 漂移和维护看板                                         | 新产品行为                 |

若某个 PR 同时需要大幅改动 extension 生产代码和 E2E 框架，应再次拆分：先让测试稳定地暴露问题，再单独提交产品修复。

## 4. M0：技术可行性 spike

先复核[本地可行性记录](./automated-real-browser-testing-design.zh-CN.md#本地可行性记录)，复用 [双端基准](../../bench/weak-network.mjs) 已有的隔离构建、视频生成、网络调度和采样。每个 spike 记录缺口、失败条件和复现步骤。现有基准直接发送 popup 消息并调整 Chromium 播放策略，不能用一次基准成功代替下面的用户操作验收。

### E2E-001：锁定工具版本和最小 workspace 草案

- **需求**：REQ-G02、REQ-F001、REQ-N001
- **工作**：评估并锁定 `@playwright/test`；记录 Node、Chromium、Playwright、`redis-server` 和 `redis-cli` 的版本兼容关系，以及 Linux/WSL 本地工具链与 CI service 镜像的取得方式。草拟 `@bili-syncplay/e2e` package 和 tsconfig，但暂不展开场景；为第 11 节分阶段预算建立统一的耗时、CPU、内存和 artifact 大小采样格式。
- **验收**：从仓库根目录可启动一个只打开空白 Chromium persistent context 的 spike；退出码、超时和浏览器关闭均被断言，并记录第一份资源样本。另记录受支持 Redis 版本的实际 `redis-server --version` / `redis-cli --version` 输出；若目标本地环境尚未安装，必须给出明确安装前置条件，不能把 managed 模式标成已验证。
- **估算**：0.5～1 天

### E2E-002：证明真实扩展可加载

- **依赖**：E2E-001
- **需求**：REQ-G02、REQ-F002、REQ-F003
- **工作** 在本轮独占目录用生产脚本构建扩展并加载到 persistent context，发现 MV3 service worker 和扩展 ID。分别打开扩展页和真实 action popup。若没有 Playwright `page` 事件，用 CDP 识别属于当前扩展的新 popup target，核对 `POPUP` 类型，再用浏览器输入事件操作。关闭旧 popup 并确认端口已断开后，终止目标 worker。通过不依赖该 worker 求值的入口重新打开真实弹窗。
- **验收** 校验 manifest 版本、worker URL、扩展 ID、服务地址和活动 tab。记录旧文档消失、端口断开、旧执行上下文失效、触发动作、新 target、新文档和首次端口连接请求。新 popup 先连接端口再查询，初始化完成前不得暴露默认草稿或可编辑控件，初始化后首帧和查询都须反映真实设置。依赖预先唤醒 worker、使用普通扩展页冒充 action popup 或无法对首事件归因均不通过。房间与 content 闭环由 E2E-004 验收。
- **判别力检查**：改用一个不存在的扩展目录时必须在启动阶段失败，不能退化为空浏览器仍报通过；改为不存在或其他扩展的 worker target 时终止验收必须失败，不能由刷新 popup、重载扩展或等待自动重试伪装成成功。
- **估算**：1 天

### E2E-003：证明 Bilibili route fixture 会注入 content script

- **依赖**：E2E-002
- **需求**：REQ-F002、REQ-F020、REQ-N002
- **工作**：对 `https://www.bilibili.com/video/<test-id>` fulfil 最小 HTML 和带音轨的自有媒体；媒体从初始标记即带 `muted`，并在生产脚本运行前保持 `video.muted === true`。验证 manifest content script、page bridge、视频绑定和页内分享按钮。
- **验收**：不访问公网；地址栏保留 Bilibili URL；页面能返回当前视频身份；content script 绑定前后的采样都证明初始静音，且 browser/page fixture 未调用 `play()` 或注入用户激活。禁用扩展时内容脚本断言失败；去掉初始静音时媒体前置条件断言必须在场景动作前失败。
- **决策点**：若 route fulfil 不稳定，实测并记录 HTTPS fixture server + `host-resolver-rules` 回退方案。
- **估算**：1～2 天

### E2E-004：证明双 profile、Origin、服务端握手和房间内 worker 恢复

- **依赖**：E2E-003
- **需求**：REQ-G03、REQ-F003、REQ-F004、REQ-F010、REQ-F032
- **工作**：先生成 run-scoped 临时 CA、SAN 只包含 `wssUrl` 实际回环主机名/IP 的叶证书和仅供隔离 profile 使用的信任描述，再启动独占 bootstrap sink，并把测试构建默认服务端地址指向它；随后同时启动 owner/member 两个临时 profile，发现各自扩展 Origin，用这些 Origin 创建随机端口同步服务端和 HTTPS/WSS facade。创建服务端时同时传入 run-scoped 内存管理员配置；用户名、密码、密码哈希和 session secret 只保留在测试进程内，session/event/audit store 均选用 memory provider。fixture 以其中一个已允许的扩展 Origin 调用真实登录端点取得 bearer token，供本任务直接读取房间列表和详情。owner popup 先点击真实高级信息 summary 打开面板，保存 `wss://`，再点击同一 summary 关闭并确认内部内容隐藏，然后继续点击创建房间，以真实用户入口触发连接并复制邀请串；member popup 必须在自己的隔离 storage 中完成相同的打开、保存同一 `wss://` 和关闭流程，再输入邀请串加入同一房间。owner 随后通过真实 action popup 分享当前 fixture 视频，并确认 member 已导航、绑定同一规范化共享 URL。关闭分享用 popup 并确认其文档及 port 消失后，用 E2E-002 已证明的调试协议路径执行两个独立终止周期：第一次在目标消失后创建全新 action popup，由真实入口先建立 runtime port、再查询状态，最终通过后续 port 更新和服务端收敛验证房间恢复；待重连稳定后关闭该 popup、再次确认文档及 port 消失，再终止 worker 并确认目标仍不存在，随后重载 owner 的共享视频 tab，由新注入的生产 content script 按当前顺序先发送页内分享按钮设置 hydration 以唤醒 worker，再执行房间 hydration；待新 worker 完成 bootstrap 与重连后，由 owner 在同一视频执行真实播放操作并验证跨端同步。
- **验收**：两个 profile 的 storage、tab 和 background 不共享；启动阶段只命中 bootstrap sink，即使本机 `localhost:8787` 放置诱饵服务也收不到请求；同步服务端精确允许本次 Origin，第三个伪造网页 Origin 被拒绝。owner 与 member 必须分别通过各自 popup 保存并持久化同一个 `wss://`；邀请串只含房间代码和 join token，不能代替 member 的服务端配置。随后创建/加入/分享必须让两端 extension background 各自依次完成 HTTPS `/api/connection-check`、`/` 预检以及真实 TLS、WebSocket 和同步协议握手，且分享前后直接从双方 popup、member 播放器和本 spike 服务端的只读 admin API 响应逐项证明房间已有同一共享视频；admin API 取证必须先以允许的 Origin 向 `POST /api/admin/auth/login` 提交本次内存凭据，再用响应 token 的 `Authorization: Bearer` 读取 `/api/admin/rooms` 与目标详情，缺少或伪造 token 的同一读接口必须得到 401，凭据和 token 不得写入日志或 artifact。M0 不依赖 E2E-201 才实现的可复用 room oracle。两个终止周期都必须记录各自目标 ID、旧执行上下文失效、实际首个生产事件和新 target 创建时刻：popup 周期必须证明旧 popup 文档及 port 已消失、新 popup 文档标识不同，并如实记录新 port 连接先于状态查询；端口首帧和查询答复须在初始化完成后反映已恢复设置，新 worker 最终必须以相同扩展 ID、服务端地址、房间代码和成员 token 重连，最终 popup 显示已加入且服务端在稳定窗口内不存在重复成员。content 周期必须如实记录 tab 重载后的首个 `content:get-page-share-button-settings` 先于 `content:get-announcement` 和 `content:get-room-state`，在页面重载动作前不得出现新 worker target 或 popup、alarm、自动重试等其他唤醒源，设置消息发出后必须创建新 worker，随后的房间 hydration 经生产重试路径完成，真实播放更新再从已恢复的 owner background 到达 member 播放器并稳定收敛。若生产顺序变化，必须更新首事件断言并保留后续闭环，不能复用旧 popup 或绕开先行消息让查询/房间 hydration 冒充唤醒源。若 member 未先保存真实地址、只终止一次、跳过建房或分享、只恢复未入房 popup，或通过重载扩展/测试后门恢复，REQ-F032 验收必须失败。临时信任不修改系统信任库，SAN 不匹配、错误 CA、非本 run 证书和公网回退均失败，profile 删除后无证书状态残留。
- **估算**：1～2 天

### E2E-005：校准媒体事件和时间策略

- **依赖**：E2E-003、E2E-004
- **需求**：REQ-F002、REQ-F021～REQ-F023、REQ-F029、REQ-O002、REQ-O006
- **工作**：在没有预先媒体播放或伪造用户激活的全新 headless/headed Chromium profile 中，以初始静音媒体采样远端 play、pause、seek、rate、waiting、canplay、ended；结合 `playback-reconcile.ts` 当前阈值测 paused/playing 收敛分布和消息数量。分别确定持续播放、主动操作和弱网恢复时允许的偏差、非用户跳转与倍速纠偏次数。另运行单独的有声变体，在默认浏览器启动策略下采集远端 `play()` 自动播放拒绝、异常名称和生产日志。
- **验收**：形成包含样本量、P50/P95/P99、建议容差、等待上限和消息上限的 JSON/Markdown 结果；初始静音变体通过真实 background → content → player 路径播放，有声变体因默认策略产生可诊断的 `NotAllowedError`/等价浏览器拒绝且不会变成未处理 rejection。结果能区分产品失败、自动播放前置条件失败和调度噪声；禁止使用关闭自动播放策略的启动参数把有声对照伪装成通过。
- **估算**：1～2 天

### E2E-006：验证稳定版浏览器和 Firefox 的加载路径

- **依赖**：E2E-001
- **需求**：REQ-F050、REQ-F051
- **工作**：在目标 Windows 机器验证当前稳定版 Chrome/Edge 能否加载当前 commit 产物；用 Selenium/geckodriver 临时安装 Firefox XPI，发现内部 UUID 并打开 popup。为 Firefox 实测仅作用于临时 profile 的代理或 DNS 映射、临时 CA 和回环 HTTPS fixture，使 `www.bilibili.com` / `api.bilibili.com` 请求保持目标 Origin 且不访问公网。
- **验收**：每个浏览器记录“源码构建可测”或“只能验证签名发布产物”，附实际命令、版本和限制；Firefox 还须证明 content script/page bridge 注入、所有目标请求命中本地 fixture、profile 删除后不残留 hosts/证书/代理变更。不能验证的能力必须从设计矩阵中降级，不得保留假设。
- **估算**：3～4 天

### E2E-007：关闭 Phase 0 开放问题

- **依赖**：E2E-001～E2E-006
- **工作**：把 spike 结论、选定路径、容差和限制回写技术设计；删除仅用于试验且不会进入长期框架的代码。
- **验收**：技术设计第 11 节第 1～7、9～12 项都有证据化答案；第 8 项已有统一采样格式、Phase 0 代表性资源样本和 5/10 分钟预算可行性结论，并明确把真实 P0、完整单轮和 100 轮实测分别交给 E2E-207、E2E-501、E2E-504。不得因尚不存在完整套件而阻塞 M1，也不得把 Phase 0 估算标成最终实测；评审同意进入 M1。
- **估算**：0.5～1 天

## 5. M1：E2E workspace 与基础设施

### E2E-101：创建 `@bili-syncplay/e2e` workspace

- **依赖**：E2E-007
- **需求**：REQ-F001、REQ-N003
- **工作**：创建 package、Playwright 配置和包含 `src/**`、`test/**` 的 tsconfig；把 workspace typecheck 接入根 `npm run typecheck`。
- **验收**：故意破坏一个 test fixture 类型时根 typecheck 失败；恢复后通过。不得用 `as never` 或双重断言绕开 fixture 类型。
- **估算**：1 天

### E2E-102：实现 run coordinator 和安全临时目录

- **依赖**：E2E-101
- **需求**：REQ-F002、REQ-F006、REQ-N013、REQ-N024
- **工作**：实现 run ID、相互独立的 runtime 根与 artifact 暂存根、对 E2E-104 的 bootstrap sink 生命周期编排、LIFO disposer、逐资源 timeout、退出结果合并和路径校验。根命令清理 runtime 根，但只定稿并返回 artifact 根。
- **验收**：单测覆盖启动中途失败、多个 disposer 失败、超时、重复 close、拒绝删除任一已验证根之外路径，以及 runtime 清理后 artifact 仍可供后续上传。
- **估算**：1～2 天

### E2E-103：实现 extension build fixture

- **依赖**：E2E-101、E2E-102
- **需求**：REQ-G02、REQ-F001
- **工作** 复用 `bench/lib/playback-browser.mjs` 的独占目录构建方式。指定 `BILI_SYNCPLAY_DEFAULT_SERVER_URL` 为本轮 sink，用正式脚本构建 Chrome 和 Firefox 目标，校验产物后原子发布到本轮只读目录。基准的 `driver.html` 在基准入口单独添加。
- **验收**：产物默认地址只指向本次 sink；Chrome 目标误指向 Firefox manifest、缺文件、版本不一致、复用其他 runId 的产物或浏览器直接加载共享 `extension/dist*` 均快速失败。两个 run 并发构建时，扩展文件哈希和连接目标始终属于各自 run；构建中断后不得加载半份产物或改写开发者正在使用的 `extension/dist*`。
- **估算**：1 天

### E2E-104：实现 server runtime fixture

- **依赖**：E2E-101、E2E-102
- **需求**：REQ-F004、REQ-F006、REQ-F010、REQ-N010
- **工作**：实现两阶段 fixture，并让它成为 bootstrap sink 的唯一所有者：`prepare()` 在浏览器启动前建立 sink、可选 run-scoped 临时 CA、SAN 只包含 `wssUrl` 实际回环主机名/IP 的叶证书和 profile 信任描述；Origin 发现后，`start(allowedOrigins)` 再导入 `createSyncServer`，使用随机端口、精确 Origin、内存 provider 和结构化日志。按需启动只转发到该实例的受管 TLS facade；普通请求代理 `/api/connection-check` 和 `/` 并保留 Origin/CORS，upgrade 代理到同一 WebSocket 后端。暴露 `wsUrl`、`wssUrl`、`httpUrl`、只关闭 sink 的幂等 `closeBootstrapSink()`，以及兜底关闭所有仍存活资源的幂等 `close()`。
- **验收**：sink、同步服务端和 TLS facade 使用不同随机端口；真实 WS 与 WSS 均完成 HTTP(S) 预检、WebSocket 及同步协议握手；WSS 不修改系统信任库、不关闭全局证书校验且不访问公网，SAN 不匹配、错误 CA、缺失 HTTPS 普通请求代理和非允许 Origin 都失败。握手后调用 `closeBootstrapSink()`，其端口可立即重新绑定，而既有同步连接、后端和 facade 继续可用；重复调用不报错。`close()` 在 `prepare()` 后失败、`start()` 中途失败、sink 已单独关闭和正常结束四种状态下都等待其余资源完整 shutdown、汇总关闭错误并使所有端口可重新绑定，临时证书和 profile 信任无残留。
- **估算**：2～3 天

### E2E-105：实现 Chromium browser client fixture

- **依赖**：E2E-102～E2E-104
- **需求**：REQ-F002、REQ-F003、REQ-F005、REQ-N011
- **工作**：接收 E2E-104 `prepare()` 返回的可选 profile 信任描述后启动 persistent context，发现 service worker/ID、创建活动 Bilibili tab、按 E2E-002 的结论打开真实 popup、捕获 page/worker console 和错误；把发现的 Origin 交回 server fixture 的 `start()`。fixture 禁止为暖场直接调用媒体 `play()`、注入用户激活或追加关闭自动播放限制的启动参数，并记录启动至首个场景动作的媒体调用审计。
- **验收**：两个 client 并行启动且隔离；启动至 popup 切换成功前只连接 bootstrap sink，且媒体调用审计中没有 fixture 发起的 `play()`；两个并发 run 分别终止/恢复 background 后，连接目标、扩展文件和证书信任仍属于各自 run；重复创建/关闭 20 轮无孤儿 Chromium 进程、profile 锁或信任状态残留。
- **估算**：2 天

### E2E-106：实现 Bilibili fixture contracts

- **依赖**：E2E-003、E2E-101
- **需求**：REQ-F002、REQ-F020、REQ-F024～REQ-F028、REQ-N004
- **工作**：实现普通视频及多 P、番剧 `ep` 和 `ss`、festival，以及稍后再看、收藏夹、UP 主合集各两种路径；提供 SPA、自动连播、metadata 延迟、buffering 和 video 重建控制。每个确定性媒体 contract 使用带音轨资源，自初始 HTML 同时设置 `muted` attribute/property，并提供只读静音状态与受控“有声自动播放拒绝”诊断变体。
- **验收**：每个 contract 有独立单测/浏览器 smoke；ID/标题互不相同；每次 video 重建也在 content script 绑定前保持初始静音；诊断变体只改变目标媒体的静音前置条件，不改变扩展代码或浏览器策略；运行期间无意外公网请求。
- **估算**：3～5 天

### E2E-107：实现 page models

- **依赖**：E2E-105、E2E-106
- **需求**：REQ-F005、REQ-O001
- **工作**：实现 `PopupPage`、`BilibiliPage` 和共享等待 helper；区分 action popup 与普通扩展页，并优先使用 role/name/label 等语义 locator。
- **验收**：page model 不导出内部 store 写方法；活动-tab-dependent 操作在普通扩展页实例上会拒绝执行；locator 失败时错误包含页面、操作和当前可见状态。
- **估算**：2～3 天

### E2E-108：实现 artifact 和元数据收集

- **依赖**：E2E-102、E2E-105
- **需求**：REQ-G06、REQ-N010～REQ-N014、REQ-N022
- **工作**：把 metadata、summary、无凭据上下文的 Playwright trace、遮罩截图、console、worker 和 server 日志写入独立 artifact 暂存根；操作开始后的失败摘要关联对应 `operationExecutionId`，操作前的启动失败明确记录尚无执行组。在场景启动前按敏感能力 tag 选择采集模式，凡会处理邀请串、token、密码或 cookie 的上下文都不启动原始 trace/HAR/网络正文，并输出步骤日志等价脱敏诊断。采集阶段使用字段 allowlist；实现 archive-aware 扫描器，按本次运行登记的秘密和通用 header/cookie 模式解包检查待上传文件。Firefox 等非 Playwright lane 由各 adapter 追加经过同一策略批准的驱动诊断。
- **验收**：用合成的无凭据失败和带邀请串/管理员凭据的敏感失败验证安全 artifact 齐全且可打开；runtime 根删除后 artifact 仍存在。敏感模式不得生成 trace/HAR，但必须保留不含秘密的步骤、console、播放器采样、遮罩截图和服务端事件。分别把 bearer token、cookie、管理员密码和邀请串注入普通日志、合成 trace.zip、HAR 和 WebDriver 日志，扫描必须阻止上传并让 job 失败；把同类探针放入待截图的敏感区域，截图必须按遮罩清单覆盖该区域且视觉快照不得泄露原文。清除探针后产物通过，且不能靠损坏归档或删除全部诊断伪装成功；真实 P0 失败的集成验收由 E2E-503 完成。
- **估算**：3～4 天

### E2E-109：实现场景 runner 与空集合保护

- **依赖**：E2E-101～E2E-108、E2E-110、E2E-111
- **需求**：REQ-F001
- **工作**：在 e2e workspace 内实现统一场景选择、fixture 编排、退出结果合并和 coverage 汇总入口；本任务只接入基础设施自测，不发布会被误认作完整浏览器 E2E 的根命令。
- **验收**：基础设施自测从干净 checkout 端到端完成 build fixture、浏览器启动、server/Redis 启停、artifact 定稿与清理；零场景、全 skip、Redis 不可用、浏览器启动失败或清理失败均返回非零。不能在 M2 场景尚未实现时用空测试替换 `test:e2e:smoke:plan` 后报绿。
- **估算**：1 天

### E2E-110：实现 Redis runtime fixture

- **依赖**：E2E-102
- **需求**：REQ-F001、REQ-F006、REQ-F033、REQ-F037、REQ-N013
- **工作**：实现 managed/external 两种模式。managed 模式校验受支持的 `redis-server` 版本，生成关闭持久化、仅绑定回环地址且使用随机端口/临时目录的配置，启动后立即登记 LIFO disposer，并等待 `redis-cli ping`；external 模式接收显式 `REDIS_URL`，只做健康检查而不接管进程。两种模式都生成唯一 key 前缀并在结束时清理、确认。
- **验收**：fixture 自测在未设置 `REDIS_URL` 时启动 managed Redis、完成 ping 和前缀写入/清理，结束后子进程退出、端口可重绑且无 key/临时目录残留；缺失或版本不兼容的 `redis-server` 在场景启动前给出安装要求并失败。外部 URL 不可达或健康检查失败时快速失败；使用外部实例时只清理本 run 前缀且绝不终止外部进程。两个并发 run 的端口和前缀互不串扰，启动中断和清理超时均使入口非零；E2E-305 和 E2E-308 分别负责重启与双节点集成验收。
- **估算**：2～3 天

### E2E-111：实现操作目录、断言证据与覆盖检查基础设施

- **依赖**：E2E-101
- **需求**：REQ-G04、REQ-O003、需求规格第 5.1、9 节
- **工作**：把需求规格第 5.1 节的操作键和权威断言策略展开为机器可读 operation catalog；每项包含唯一 `operationKey`、所属 requirement ID、priority、独立 `assertionPolicy`、非空 `requiredAssertionKeys`、断言键到类别的固定映射和 `requiredAssertionCategories`。实现共享断言 helper 和本地 coverage check：每个 catalog 操作实例开始时先由 helper 分配本次尝试内唯一的 `operationExecutionId`，真实用户动作、自动加载/刷新、生命周期事件以及 runner 驱动的后台终止、浏览器退出、reaper 等非手势操作都不得遗漏；每条证据同时记录 `runId`、`scenarioId`、`attemptId`、`operationExecutionId` 和本次尝试内唯一的 `evidenceId`。检查器以完整执行组为单位，对权威策略、catalog 必需断言键、必要类别与本次实际通过证据做精确集合差。后续 M2～M4 场景从首个用例起直接产出该证据，不在 M5 返工补 tag。
- **验收** 同一需求可以占多行。逐行展开后，每个操作键须唯一，并恰好匹配一种策略。对照第 5.1 节验证 priority、requirement、policy 和类别，拒绝漏键、多键、重复声明或空 `requiredAssertionKeys`。以下对照逐项移除或篡改一条证据，每次都应精确指出缺失项。
  - **弹窗与页面** 移除高级信息关闭时的 summary 点击或隐藏结果，默认地址与裁剪调整各自的输入、回填或反馈，浮层关闭或快捷停用。全屏进入须核验动作、分享按钮卸载及新 toast 的位置。退出须核验真实退出、旧提示宿主移除、普通容器新 toast 及按钮重新可用。
  - **生命周期** 移除旧 popup 和端口断开、新文档首次连接、content 设置首事件或恢复后的对端结果。依次删去离线断连与失败重试、Redis 保留和维护提示、新文档重新绑定及 hydration、共享页关闭后的绑定清除与手动重开。逐项复核四条路径各自的最终状态和对端同步，任意错误或 `room_not_found` 不能替代恢复成功。
  - **管理后台** 逐一删除六个导航目标的路径、标题、选中项或页面内容，检查筛选、排序方向、选择与清空选择、overview 的 readyz 及 rooms 的详情查询。每个自动刷新关闭操作都要证明整个窗口无请求。逐项删除五个单项及两个批量取消操作的关闭、重开重置、无请求或客户端稳定证据，另测结果框关闭后无重复请求。断开会话的成功、operator 与 admin 授权成功分别取证。
  - **策略和分组** 删除 `playback.user.seek` 的对端或稳定窗口、`browser.exit.no-session-recovery` 的重启后可见结果，或把 `ownership.owner-leave` 降为 `local-visible`。服务端结果不能补对端结果，兄弟操作不能补缺。分别把同一次 seek 或 share 的证据拆到不同操作实例、场景或重试，所有片段都通过也须报告未覆盖。
  - **完整性** 拒绝未知键、未展开的键、只写 tag 或需求 ID、重复证据 ID、复用执行 ID、无执行 ID 的自动事件、空测试、跳过和未执行的断言。正向对照用主流程、分域场景和诊断重试各自提交完整执行组，保留三组记录。首次失败或跳过仍使完整 job 失败。
- **补充判别力**：对 `admin.auth.restore-retry` 分别删除错误页按钮点击、点击后新的 `/api/admin/me` 请求、同一 bearer token 和恢复后身份可见证据，对 `playback.user.hold-fast-forward` 分别删除发起端临时 3× 可见、服务端所收快照保持基础倍速、接收端位置跟进和稳定窗口内双方基础倍速证据，coverage check 都必须失败。登录成功、业务页面 error-retry、永久 `set-rate` 或普通 `seek` 等兄弟操作不能补这些缺口。
- **新增对照** 分别移除反向暂停、任一新增列表入口的身份断言、弱网操作帧命中、恢复窗口、v6 重连首帧、公告撤回后的扩展端结果。逐次断言缺失项，正向控制、其他列表、常规播放和管理端成功均不能补缺。
- **估算**：2～3 天

## 6. M2：P0 双客户端 smoke

### E2E-201：实现 room oracle

- **依赖**：M1
- **需求**：REQ-F011～REQ-F014、REQ-F030、REQ-O001
- **工作**：从两端 popup、导航和经 fixture 内存管理员认证的只读 admin API 聚合成员、共享视频和房间观察，不读取内部 store。
- **验收**：能发现“服务端有状态但接收端 UI 未更新”和“成员增量更新但分享所有者仍陈旧”两类差异。
- **估算**：1～2 天

### E2E-202：实现 playback oracle

- **依赖**：E2E-005、M1
- **需求**：REQ-F021～REQ-F023、REQ-O002、REQ-O006
- **工作**：实现近同时采样、连续稳定窗口和统一 timing policy；所有 elapsed 使用本地 monotonic 值。
- **验收**：暂停、动态播放和倍速分别有正负对照；人为让 member 不应用 seek 时确定失败。
- **估算**：2～3 天

### E2E-203：实现 stability oracle

- **依赖**：E2E-104、E2E-202
- **需求**：REQ-F022、REQ-O003
- **工作**：统计操作窗口内更新数量、actor/seq、状态翻转和未处理错误。
- **验收**：注入一个重复上报探针时，最终播放器即使看似一致也必须因消息风暴失败。
- **估算**：1～2 天

### E2E-204：实现 P0 完整旅程

- **依赖**：E2E-201～E2E-203
- **需求**：REQ-G03、REQ-F002、REQ-F010～REQ-F014、REQ-F021、REQ-F023、REQ-F031
- **工作**：owner 打开页面和 popup，点击真实高级信息 summary 打开面板、保存随机 server，再点击同一 summary 关闭并确认内部内容隐藏，然后建房、复制邀请；member 从不含目标视频的普通标签页打开自己的 popup，完成相同的打开、保存同一个 server 和关闭流程后再输入邀请入房；owner 分享，确认 member 自动打开规范化 URL，在双方页面逐一确认媒体从初始解析起静音且 fixture 从未调用 `play()`，再由 owner 经真实用户入口执行 play、seek、rate、pause；member 离房。
- **验收**：每一步按操作策略验收，播放操作必须验证发起端、接收端和稳定窗口；首个远端 play 前两端均是带音轨且 `muted === true`，没有预热用户激活或浏览器策略豁免。member profile 的持久化服务端地址必须等于 owner 使用的随机地址，省略该保存步骤或保留 bootstrap sink 时用例须在 join 阶段失败；单次运行 5 分钟内；连续本地运行 20 次无 harness failure。
- **估算**：2～3 天

### E2E-205：验证 smoke 的判别力

- **依赖**：E2E-204
- **需求**：REQ-O005
- **工作**：分别临时禁用分享转发、pause 应用、seek 应用和 leave 通知；另只移除 member 媒体的初始静音，不修改扩展实现、owner 媒体、浏览器启动参数或用户激活状态。逐一运行 smoke 并记录失败步骤。
- **验收**：前四个对照均因预期断言失败；member 有声对照专用 runner 记录静音前置条件缺失但只在这次负向运行中继续到首个远端 play，必须在分享/导航/绑定均成功后，只因该 `play()` 被默认自动播放策略拒绝而无法收敛，并保留 rejection 诊断。若它只报告前置静音缺失便提前结束、媒体无音轨、owner 也改变、fixture 暖场或其他原因失败，不算有判别力。逐项还原后 smoke 通过，工作树只保留本任务的预期改动。
- **估算**：1 天

### E2E-206：验证播放中晚加入和快照补龄

- **依赖**：E2E-201、E2E-202、E2E-204
- **需求**：REQ-F030
- **工作**：owner 以非 1 倍速分享并开始播放，在可控延迟后才让 member 加入；同时记录服务端发送前快照、`playbackAgeMs`、`playbackRate` 和两端本地 monotonic 采样。
- **验收**：member 收到当前共享视频，并收敛到 `snapshot.currentTime + ((playbackAgeMs + localElapsedMs) / 1000) * playbackRate`，而不是停在原始陈旧位置；分别临时让接收端忽略 `playbackAgeMs` 和忽略倍速乘数时，用例都必须因位置偏差失败。
- **估算**：1～2 天

### E2E-207：接通可执行 smoke 根命令和阶段性 CI

- **依赖**：E2E-109、E2E-204～E2E-206
- **需求**：REQ-F001、REQ-N001
- **工作**：新增根命令 `test:e2e:browser:smoke` 并接入实际 P0 旅程；在它端到端可执行后删除或改造只打印 JSON 的 `test:e2e:smoke:plan`，避免计划输出继续冒充 E2E。同时在 GitHub-hosted Ubuntu runner 新增独立且非 required 的 `browser-e2e-smoke` job，执行该命令并上传经过安全检查的 artifact。完整 `test:e2e:browser` 与 non-required 的 `browser-e2e` 留给 E2E-501 在 M3/M4 全部完成后接通，提升为 required 则留给 E2E-506。
- **验收**：从具备已声明工具链的干净 checkout 执行 smoke，完成构建、真实浏览器/扩展、服务端、artifact 和清理；任一步失败、零场景或 skip 都返回非零。`browser-e2e-smoke` 从 `npm ci` 开始安装已声明工具链并实际运行同一根命令，记录真实 P0 命令在本机和 GitHub-hosted runner 上的耗时、CPU、内存及 artifact 大小，验证 5 分钟目标或更新有依据的预算；不得继续引用 Phase 0 代表性估算。该 job 保持独立且非 required，不能声称已覆盖完整 P0/P1 catalog，也不能与未来 `browser-e2e` 复用检查上下文。
- **估算**：1 天

## 7. M3：操作、页面、生命周期矩阵

首批命令为 `npm run test:e2e:browser:pages`。15 个隔离场景按需求表核验 105 个不同操作键。单独选场景时只检查该场景的执行证据。

| 任务    | 本轮验证                                                                                         |
| ------- | ------------------------------------------------------------------------------------------------ |
| E2E-301 | F010～018，31 项。含改址、拒绝、弹窗启停及两种初始化顺序                                         |
| E2E-302 | F020、024，48 项。九类路由的身份与分享，以及媒体迟到时的最新快照                                 |
| E2E-304 | F025～027，19 项。复用现有媒体控件测试连播归属、本地播放隔离及切换。双向播放压力测试仍在 E2E-303 |
| E2E-307 | F028，7 项。页内按钮、浮层、提示与原生全屏进退                                                   |

第二批命令为 `npm run test:e2e:browser:resilience`。22 个场景核验 58 个不同操作键，包含不记覆盖的内存服务重启对照。与 M2 和首批页面测试去重后覆盖 94 个 P0、71 个 P1。剩余管理后台与公告共 147 个 P1，见 M4。

| 任务    | 第二批验证                                                                      |
| ------- | ------------------------------------------------------------------------------- |
| E2E-303 | F021～023，共 25 项。双向控制、真实键盘长按、远端事件和位置收敛                 |
| E2E-305 | F031～033、036，共 12 项。入离房、两种 worker 唤醒、四种恢复和同一 profile 重启 |
| E2E-306 | F034、035，共 6 项。竞争操作、标签页创建期间的过期状态、所有权及首次发布失败    |
| E2E-308 | F037，共 1 项。隔离子进程意外退出，存活节点清理后在后续扫描中重试               |
| E2E-309 | F029，共 14 项。保序延迟、双向弱网控制、服务端跳时和连接首帧                    |

### E2E-301：Popup 全操作场景

- **依赖**：M2
- **需求**：REQ-F010～REQ-F018
- **工作**：覆盖高级信息面板 open/close、合法/非法服务器地址、Enter join、确认取消、替换分享、打开共享视频、复制、设置持久化、pending 和服务端错误。高级信息 open/close 分别点击真实 summary，关闭后断言服务器地址、页内按钮设置和日志内容重新隐藏。`save-ws`、`save-wss` 分别在保存后通过 create/join 触发真实握手；`adjust-default` 在独立运行中先保存非默认值再输入空白，核验默认地址回填与反馈，触发并观察本轮 sink 的探测和预期拒绝，`adjust-trim` 输入带首尾空格的合法地址并核验发送值已裁剪、回填值、反馈及真实握手；`reconnect-after-change` 在已入房时切换至同一后端的另一端口并验证旧连接退出、新连接握手和入房，不用同一连接证据同时代替这些操作键。
- **冷启动** 延迟配置读取，验证新 popup 在初始化期间不暴露可编辑默认值。分别安排端口先返回、查询先返回、初始化中途关闭和存储读取失败。正常路径核验已保存设置且迟到答复不能覆盖新状态，关闭路径核验旧端口不会收到迟到状态，失败路径核验可见的初始化错误。
- **验收**：使用 E2E-111 的 coverage check 证明需求规格第 5.1 节为 REQ-F010～REQ-F018 展开的每个操作键均有本次实际通过的必要断言及类别证据；删除 `popup.advanced-info.{open,close}` 任一键或关闭后的内容隐藏断言、`popup.server-url.{adjust-default,adjust-trim}` 任一路径的输入/回填/反馈断言、`room.join-enter`、任一确认/取消分支或任一错误键时检查失败，不能由同需求下的兄弟操作代替。
- **估算**：3～4 天

### E2E-302：九类页面和身份场景

- **依赖**：M2、E2E-106
- **需求**：REQ-F020、REQ-F024、REQ-F027
- **工作** 按需求 §4.2 参数化九类路由。分别验证注入、身份、标题、按钮挂载和分享。多 P、festival `bvid + cid`、番剧 `ep` 与 `ss` 分别构造快照或地址栏滞后的反例。六种列表入口各用不同的 `bvid`，验证 `cid` 优先于 `p`，并独立验证缺 `bvid` 时不能从地址栏推断视频。
- **验收** 接收端打开预先给定的规范 URL。删除某一路由匹配或交换 `ep` 和 `ss` 的身份优先级时，只有对应断言应报出缺失或陈旧身份，其他入口的结果不能补缺。
- **估算**：3～5 天

### E2E-303：播放和缓冲场景

- **依赖**：M2
- **需求**：REQ-F021～REQ-F023
- **工作**：让房主和普通成员分别发起 play/pause/seek/永久 rate，分开验证 `playback.user` 和 `playback.member` 两组操作。另覆盖缓冲、waiting/stalled/canplay、soft apply、hard seek、ended 和 video 重建。另在操作者已有活动 rate-only soft apply 会话时执行 `playback.user.hold-fast-forward`：确定性 Bilibili 页面夹具按当前站点语义处理真实 ArrowRight keydown/repeat/keyup，按住期间把 live rate 临时切到 3×，释放时恢复按下前保存的纠偏倍率；用例必须通过浏览器键盘 API 驱动，不得直接赋值 `video.playbackRate` 或 `currentTime`。记录按住前的房间基础倍速、纠偏倍率和两端位置，按住到足以让发起端前进量超过普通基础倍速推进量与动态容差后释放，并持续采集该手势触发的 `playback:update`、服务端结果和两端播放器状态。
- **验收**：每类信号既验证最终结果，也验证没有反向回声污染；固定窗口等待不进入用例。`playback.user.hold-fast-forward` 必须提交独立的 `initiator-visible`、`server-result`、`peer-result` 和 `stability-window` 证据：发起端实际进入临时 3× 并在释放后继续/完成原纠偏；该手势期间每个被服务端接受的快照都携带按住前的房间基础倍速而非 3× 或纠偏倍率，同时至少一个快照的 `currentTime` 体现超出普通播放推进量的前向跳跃；接收端在保持基础倍速的同时于统一上限内跟进该位置，最后双方稳定回到同一基础倍速。用文件备份分别做两个单因素负向对照：临时让 `isRateControlGesture` 把 ArrowRight 当成永久倍速接管时必须只因 3×/纠偏倍率污染房间而失败；临时让 ArrowRight keydown 不刷新 `lastUserGestureAt` 时必须在仍真实进入 3×、且基础倍速未污染的前提下，只因位置跳跃未及时到达接收端而失败。每次还原后重跑均通过；直接写媒体属性、未建立活动纠偏会话、负向对照因夹具未进入 3× 或其他前置条件失败都不算有判别力。
- **估算**：4～6 天

### E2E-304：导航和本地浏览隔离

- **依赖**：E2E-302、E2E-303
- **需求**：REQ-F025～REQ-F028
- **工作**：覆盖共享者自然结束自动连播、非共享者连播不接管、手动选集不自动共享、非共享页加载即暂停后手动本地播放、前进后退、快速 A→B→C→D 和共享视频被远端替换。`ss` 切集时保留自然结束前的身份作比较。
- **验收**：房间共享源、活动页面、播放器状态和消息数量全部收敛；非共享本地播放不改变房间。
- **估算**：4～6 天

### E2E-305：连接和 background 生命周期

- **依赖**：M2、E2E-110
- **需求**：REQ-F031～REQ-F033、REQ-F036
- **工作** 两端入房并通过真实 action popup 共享视频后，按 E2E-002 分别终止 worker 两次。第一轮关闭旧 popup 及端口，打开新 action popup，确认连接请求早于查询，初始化完成后再核验已恢复的设置、房间和跨端同步。第二轮重新关闭 popup 和端口、终止 worker，通过重载共享页唤醒，核验设置、公告、房间 hydration 的实际顺序和后续播放。
- **恢复路径** 分别执行[需求规格](./automated-real-browser-testing-requirements.zh-CN.md#55-房间和连接生命周期)中 REQ-F033 的四个操作，每次用独立执行组并在结束后验证新的跨端控制。
  1. 单端离线时结合浏览器离线模式和受管代理断开已有 WebSocket，保留对端在线。核实首次重试未成功后恢复通信，比较连接前后的成员 ID、新会话和错误清除状态。
  2. 通过测试子进程的生产关闭路径重启服务，捕获维护提示。新进程在原地址使用 E2E-110 的同一 Redis 实例和前缀，核验新 PID、原身份、新房间快照和维护提示消失。另以不持久化的内存服务验证 `room_not_found`、清空房间与错误提示。
  3. 重载前后核对不同的文档 ID、同一规范 URL 和新文档取得的当前播放状态。控制操作必须来自新文档。
  4. 关闭唯一共享 tab，保留无关标签页。核对 popup 高级日志中的绑定清除、房间及共享视频保留。对端更新播放时不应自动开页，再点击共享卡片，确认重开或认领后可以反向控制。
- **验收** 每次终止记录原 target、旧执行上下文失效、首个生产事件和新 target，排除 alarm、自动重试、测试求值或复用旧 popup 提前唤醒。`background.terminate.recover-popup` 与 `background.terminate.recover-room` 各自提交发起端、服务端证据，`background.terminate.recover-message` 还要有对端播放器及稳定窗口证据。自动重连复用身份，显式离房再加入不得复用。完全退出后用原隔离 profile 重启，popup 不在房内，服务端旧会话消失且稳定窗口内不再出现。缺少任一触发条件、固定终态、恢复后跨端结果或必要的稳定窗口时必须失败，临时错误不能替代恢复成功。
- **估算**：4～5 天

### E2E-306：并发、陈旧快照和分享所有者

- **依赖**：E2E-303、E2E-305
- **需求**：REQ-F034、REQ-F035
- **工作**：覆盖不同 actor 近同时 seek/play、打开 tab await 期间新状态超越旧状态、所有者离开/回连和成员增减；对离开和重新加入造成的归属转移注入一次“首次 `room_state_updated` 被事件总线拒收”，随后保持房间空闲并等待 `pending-resync-queue` 重试。
- **验收**：能抓住不同 actor 的旧状态回放、增量后所有者陈旧和断线后错误抢占三类回归；首次归属重同步发布失败后，不执行后续 share/playback/profile/成员操作且不刷新页面，客户端仍最终收到重试产生的完整房间态并与服务端所有者一致。临时禁用该重试轨迹时，此负向场景必须因所有者持续陈旧而失败。
- **估算**：4～6 天

### E2E-307：页内 UI smoke

- **依赖**：E2E-302
- **需求**：REQ-F028
- **工作** 验证短提示、按钮拖动、浮层打开、经 pointerleave 或 focusout 正常关闭以及快捷停用。另在设置启用时用页面按钮调用原生全屏 API，分别在进入、退出之后让对端触发内容可区分的新 toast。
- **验收** `page-ui.fullscreen-mount` 要求 `document.fullscreenElement` 为播放器容器、分享按钮已卸载且新 toast 可见于该容器内。`page-ui.fullscreen-exit-remount` 要求真实退出全屏，按钮在 `document.body` 下可用并能打开浮层，最新 toast 挂在普通容器，旧提示宿主移除。保留原播放器 DOM，防止删除整个容器掩盖挂载错误。两键分别取证。`page-ui.settings-popover.{open,close,quick-disable}` 也各自取证，正常关闭后按钮仍可用，快捷停用须写入设置。
- **估算**：2～3 天

### E2E-308：runtime index reaper 一次性通告重试

- **依赖**：E2E-110、E2E-305、E2E-306
- **需求**：REQ-F037
- **工作**：增加使用唯一 Redis key 前缀的双节点 server/runtime store fixture；让存活浏览器客户端与离线节点成员进入同一房间，通过可控租约触发 reaper 清理，并令事件总线只拒收首次清理通告。随后保持房间空闲，触发下一次 sweep，验证它在“没有离线节点”提前返回前重试保留记录。
- **验收**：首次通告失败、后续扫描已无法重新发现该房间且没有 share/playback/profile/成员操作或页面刷新时，存活客户端仍最终移除幽灵成员并获得完整房间态中的正确所有者；临时停用保留记录重试后，用例必须因成员或所有者持续陈旧而失败。Redis、端口、租约时钟和进程均按 run 隔离并在失败时留存诊断。
- **估算**：2～4 天

### E2E-309：弱网控制和 v6 计时

- **依赖** E2E-202、E2E-203、E2E-303、E2E-305
- **需求** REQ-F029、REQ-O002、REQ-O006
- **工作** 复用基准的保序调度和连续恢复计算。分别跑延迟突增、积压、持续延迟和抖动。另在持续延迟期间由两端分别发起暂停、继续、跳转和永久倍速修改，验证目标操作帧确实命中延迟。叠加服务端墙钟跳变，并在另一场景重建连接，检查 `relayElapsedMs` 的连接边界。
- **验收** 每个操作都须收敛到预期状态，偏差、恢复耗时、额外跳转、倍速震荡和反向广播不得超过 E2E-005 校准的预算。去掉延迟、关闭对端应用或让新连接沿用旧传输间隔时，应分别因注入未命中、未收敛或错误补偿失败。
- **估算** 2～3 天

## 8. M4：管理后台 E2E

### E2E-401：实现 admin server 和 AdminPage fixture

- **依赖**：M2
- **需求**：REQ-F040、REQ-F041
- **工作**：生成内存管理员配置，打开真实构建后的 admin UI；实现登录、身份恢复重试和导航 page model。`admin.auth.restore-retry` 先通过真实登录取得并持久化 token，再重载受保护路由；让第一次 `/api/admin/me` 因网络或 5xx 失败，确认错误页后点击其“重试”按钮，并让下一次真实 `/api/admin/me` 成功，不得重新登录或直接调用 context 方法。导航 page model 必须从当前页面点击真实侧栏菜单，分别驱动 overview、rooms、events、audit、config 和 announcement 六个目标，不得用 `page.goto()` 或直接写 history 代替菜单交互。rooms 分别实现 keyword、status、include-expired 筛选，created-at/last-active-at/member-count 排序及升降序、分页/页大小、真实行选择/取消选择和详情抽屉；events 分别实现 event、room-code、session-id、remote-address、origin、result、time-range、include-system 筛选，分页/页大小和事件详情；audit 分别实现 actor、action、target-id、target-type、result、time-range 筛选，分页/页大小和请求 JSON 详情。overview、config、rooms、events、audit、announcement 分别覆盖 load、manual refresh 和 error-retry；overview、rooms、events、audit 另覆盖 auto-refresh enable/disable，其中 overview 同时观测 overview 与 readyz 查询，rooms 保持详情抽屉打开并同时观测房间列表与详情查询。
- **验收**：密码仅存在测试进程内存；登录成功、失败、会话过期、退出和身份恢复重试均可观察。`admin.auth.restore-retry` 独立提交错误文案及按钮可见、真实按钮点击、点击后新增且携带原 bearer token 的 `/api/admin/me` 请求、成功响应和管理员身份/受保护页面恢复证据；初次失败只能消费一次，点击前不能提前重试，且全程不得出现第二次登录请求。Authorization 值只在测试进程内比较，运行证据仅记录不含 token 的 `sameBearer=true`，不得把 header 原文写入日志或 artifact。`admin.navigation.{overview,rooms,events,audit,config,announcement}` 六个展开键各自提交独立 operation evidence，并逐项绑定点击后的精确 path、对应页头标题、唯一侧栏选中项和目标页面可见内容四项 `initiator-visible` 断言；直接打开目标路由或复用另一菜单项的任一断言都不计覆盖。REQ-F041 其余每个展开键也提交独立 operation evidence，rooms 的排序值分别断言真实 `sortBy`/`sortOrder` 和显示行序，使用人数、创建时间、活跃时间顺序不同的房间，各筛选值分别断言对应查询参数；选择/清空选择分别断言已选数量和批量操作栏显隐。每个 load、manual refresh、error-retry、auto-refresh operation 的 `requiredAssertionKeys` 逐条绑定其驱动的全部查询：除 disable 外都必须观察后续请求，disable 则在一个完整刷新周期加容差内证明无请求；overview 不可遗漏 readyz，rooms 在详情打开时不可遗漏 detail。删除身份恢复重试的任一必要证据、任一导航键或导航必要断言、config 的任一基础操作、任一筛选、排序方向、选择/清空选择、详情、分页、任一 fanout 查询证据或 disable 稳定窗口时 coverage check 必须失败。
- **估算**：2～3 天

### E2E-402：实现治理动作场景

- **依赖**：E2E-401
- **需求**：REQ-F042、REQ-F043
- **工作**：为每种治理动作创建独立房间夹具。从 admin UI 对在线房间执行关闭、清视频、踢人和断开会话；提前过期前先让客户端离线并等待服务端移除会话，使房间满足“无在线成员”前置条件，过期后再让原隔离 profile 恢复连接并观察房间不存在。批量关闭与批量过期分别建夹具，后者同时包含可过期空闲房间和应拒绝的在线房间。另参数化五个单项和两个批量动作：打开实际原因确认框、输入非空原因、点击“取消”、重新打开验证状态重置；批量操作成功/部分失败后点击实际关闭控件关闭结果框。
- **验收**：每个成功动作既验证后台结果，也验证扩展客户端的状态/断连/错误；断开会话必须验证当前房间上下文被清除、停止自动重连并显示专用错误；单个与批量过期的客户端证据必须来自恢复连接后的 popup 房间清理/错误，不能伪造向在线房间广播不存在的“过期成功”。批量关闭与批量过期分别覆盖成功及部分失败。七个取消操作各自证明确认框关闭和旧 pending action 已清除；重新选择同一动作打开确认框时，pending action 只能是这次新建的当前 action，提交状态必须未激活，错误和原因必须为空，并跨统一稳定窗口证明没有对应治理请求、房间或客户端状态变化。不得用关闭图标、直接回调、同一 action 的 confirm/success、另一个 action 或单/批量兄弟取消替代。批量结果框关闭后不可见，并跨同一稳定窗口证明没有重复治理请求。
- **估算**：3～5 天

### E2E-403：实现角色授权矩阵

- **依赖**：E2E-401
- **需求**：REQ-F044
- **工作**：参数化 viewer/operator/admin 的 UI 可见性；验证 viewer 直接调用治理 API 被服务端拒绝，并验证 operator、admin 的同一治理调用获授权。
- **验收**：viewer 的隐藏按钮和直接 API 越权两层均有断言；`admin.authorization.operator.server-success` 与 `admin.authorization.admin.server-success` 分别具备发起端可见和服务端成功证据，不能复用一个角色的请求补另一个角色，不构造当前权限模型中不存在的 operator 拒绝。
- **估算**：1～2 天

### E2E-404：公告管理和扩展接收

- **依赖** E2E-401、E2E-403
- **需求** REQ-F041、REQ-F044、REQ-F045
- **工作** 通过管理页发布、替换、撤回，分别走确认与取消。校验等级、计划时间、到期时间、撤回原因和各项拒绝条件。另开管理会话验证固定轮询和旧查询迟到不覆盖新结果。对照只读与可管理角色的控件及写权限。
- **验收** 按操作核对真实请求与结果，取消或表单校验失败不得写入。两个隔离扩展分别验证通知、警告、晚加入、公告替换、撤回和过期。分别点击 popup 和页内关闭，验证同 ID 记忆、其他客户端仍可见和新 ID 再显示。已有置顶警告随全屏进退立即移位，通知不生成页内横幅。后台写成功不能替代扩展端证据。
- **估算** 2～3 天

## 9. M5：GitHub-hosted CI 硬门禁

当前实现把冒烟、页面、故障恢复和管理端共 53 个场景纳入同一次检查。先运行冒烟，成功后用两个隔离进程执行剩余场景。各场景有独立 runId，套件清单按 suiteId 和提交绑定。E2E-504 第二批稳定性通过，耗时 97/100 轮达标。E2E-505 已完成。参见[E2E-506 一次性验收记录](../reference/browser-e2e-gate.zh-CN.md)。

### E2E-501：新增 `browser-e2e` workflow job

- **依赖**：M3、M4
- **需求**：REQ-G01、REQ-N001、REQ-N002
- **工作**：新增根命令 `test:e2e:browser`，并在 Ubuntu runner 安装锁定 Chromium；`browser-e2e` 在同一 job 配置锁定版本的 Redis service、`redis-cli ping` 健康检查和 job-scoped `REDIS_URL`，由 run coordinator 为 `E2E-305` 和 `E2E-308` 分别创建并清理唯一 key 前缀，不得依赖并行 `redis-integration` job 的 service。命令先跑 smoke，再运行完整 P0/P1 分域矩阵和 admin-ui 真实客户端场景；与现有 verify 并行。该完整 job 初次接通时保持 non-required，并与 E2E-207 的 `browser-e2e-smoke` 并存、使用不同检查上下文；smoke 无需启动 Redis。只有 E2E-504 soak 与 E2E-505 追踪完成后，E2E-506 才把 `browser-e2e` 提升为 required 并移除阶段性 smoke。
- **验收**：干净 CI 环境从 `npm ci` 开始能启动并通过 Redis 健康检查、注入连接地址、执行 `E2E-305` 与 `E2E-308` 并清理登记的 key 前缀；Redis 启动、健康检查、连接或清理失败时 job 非零。权威优先级表展开后的任一 P0/P1 操作键、断言策略、必要断言键、必要断言类别或 admin-ui E2E 缺失/失败时 job 非零；smoke 失败时长矩阵跳过但安全 artifact 仍上传；job 总 timeout 明确，并记录完整 GitHub 检查从开始到结束的耗时、CPU、内存和 artifact 大小，验证 `REQ-N001` 当前 10 分钟目标。若不达标，先优化；若需调整目标，必须基于实测修改需求规格并取得评审同意，不能仅记录慢值后继续。E2E-504、E2E-505 完成前 `browser-e2e` 必须保持 non-required，`browser-e2e-smoke` 也必须继续存在。
- **估算**：1～2 天

### E2E-502：实现变更分类

- **依赖**：E2E-501
- **需求**：需求规格第 8 节
- **工作**：runtime、e2e、构建和 workflow 改动运行浏览器 E2E；纯文档/翻译通常可跳过，但承载第 5.1 节权威操作/策略映射的 `docs/design/automated-real-browser-testing-requirements.zh-CN.md` 必须排除在 docs skip 集合之外，其任意改动都运行完整 browser E2E 和规格—catalog 漂移检查。分类逻辑放在可测试脚本，不散写多份 YAML 表达式。
- **验收**：表驱动测试覆盖每个 workspace、根配置、lockfile、workflow、fixture 和 docs；单独修改权威需求文件时必须选择完整 browser E2E 并执行漂移检查，单独修改可跳过的普通文档时仍选择 docs skip，修改分类规则本身必须运行分类器测试；未知路径默认运行而非跳过。
- **估算**：1～2 天

### E2E-503：接入 artifact 和失败摘要

- **依赖**：E2E-108、E2E-501
- **需求**：REQ-G06、REQ-N010～REQ-N014、REQ-N022
- **工作**：只从 artifact collector 生成的 allowlisted 上传清单中上传摘要和失败 trace/等价驱动诊断；上传前重新执行 archive-aware 扫描，在 job summary 展示场景、分类、浏览器版本、第一失败步骤和被拒绝产物原因；上传完成后以 `always()` 独立清理该 runId 的 artifact 根。
- **验收**：先证明 runtime 根已删除且已扫描 artifact 仍能上传；断言失败、浏览器崩溃、清理失败、artifact 生成失败、秘密扫描失败和上传失败六种情况都能得到非零 job 及无敏感信息的可读摘要。真实 P0 建房/入房失败时不得生成 trace/HAR，但须保留不含邀请串的步骤、console、播放器采样、遮罩截图和服务端事件。向压缩 trace/HAR 注入测试 bearer/cookie 时上传步骤必须拒绝该文件，不能因测试命令先行清理或扫描器 fail-open 而通过。
- **估算**：1～2 天

### E2E-504：执行 100 轮稳定性 soak

- **依赖**：E2E-501～E2E-503
- **需求**：REQ-N001、REQ-O004、需求规格第 3.2 节第 1 项
- **工作**：在实际 GitHub-hosted Ubuntu runner 上，以独立且非 required 的 soak workflow 复用 E2E-501 `browser-e2e` 的相同 runner image、安装步骤、完整命令和 Redis service 配置，触发 100 次拟设为 required 的完整检查；每轮覆盖权威清单展开后的全部 P0/P1 操作键（包括 `E2E-305` 的 Redis 重启和 `E2E-308` 的双节点清理）及其断言策略、必要断言键、必要断言类别和 admin-ui 真实客户端场景，并按场景域记录产品失败、harness 失败、完整检查耗时、CPU、内存和 artifact 大小。
- **验收**：附上 100 个实际 GitHub Actions run/job ID 与链接；100 次完整套件运行中 harness failure 不超过 1 次，且每个失败有根因。缺少证据的轮次保留失败状态并计入统计，不能以重跑代替。每个成功轮次的 operation coverage 的操作键、断言策略、必要断言键和必要类别集合差均为空，并包含 `reaper.failed-first-announcement.retry-converge` 的实际 `peer-result` 及稳定窗口证据；逐轮记录从检查开始到结束的 GitHub-hosted 总耗时并验证当前已批准的 `REQ-N001` 目标，预算结论未通过时不得进入 E2E-506。结束后无 run 前缀残留。不能用本地或 self-hosted 机器、只跑 P0 smoke、跳过 Redis 场景或与 E2E-501 不同的 runner/安装/service 配置代替。稳定性或预算未达标时先修基础设施，不启用 required check。
- **估算**：2～4 天，取决于完整套件耗时和失败轮次

[试跑和报告说明](../development.zh-CN.md#浏览器稳定性验证)。两轮试跑只验证编排、证据复核和报告链路。两批正式验证的结果及第二批全部作业链接见[E2E-506 一次性验收记录](../reference/browser-e2e-gate.zh-CN.md)。

[首次试跑](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51322960002)通过 1/2 轮。第 1 轮耗时 596 秒，覆盖 53 个场景、312 个操作键，距 600 秒预算仅余 4 秒。第 2 轮耗时 590 秒，失败于 `admin.authorization.operator.ui-visibility`。本地将房间详情响应延迟 750 毫秒可复现：抽屉已打开，测试在加载期间读到了空按钮列表。三个角色现统一等待目标房间的成员显示后再检查权限。保留第 2 轮的原始失败，未以重跑替换。

### E2E-505：完成需求—场景追踪汇总

- **依赖**：E2E-111、M3、M4
- **需求**：REQ-G04、需求规格第 5.1、8、9 节
- **工作**：复用 E2E-111 的 catalog、断言 helper 和 coverage check，汇总 M2～M4 场景的精确 operation keys、断言策略、browser/page tags 及运行证据，生成需求—操作—策略—断言—场景双向追踪摘要；required-check 配置读取同一 catalog 和执行证据，不复制另一套覆盖规则。
- **验收**：每个 P0/P1 展开操作键、断言策略、必要断言键和必要类别都能反查至少一个实际场景及最近结果，且每个场景都能反查需求；阶段性 smoke 与完整门禁使用不同 check 名称，不能以范围较小的成功结果满足 branch protection。E2E-111 的全部判别力与策略测试作为该任务的前置门禁持续运行。
- **估算**：1～2 天

[追踪报告说明](../development.zh-CN.md#m5-完整浏览器检查)。`browser-e2e` 的同一份归档包含可跳转的 `traceability.md` 和逐条带证据的 `traceability.json`。检查单次覆盖情况时以该提交完整套件的结果为准，E2E-504 的稳定性判定仍需独立完成。

### E2E-506：启用 branch protection 门禁

本次切换采用维护者批准的[E2E-506 一次性验收记录](../reference/browser-e2e-gate.zh-CN.md)。以下为常规验收要求，后续批次不继承本次例外。

- **依赖**：E2E-504、E2E-505
- **需求**：REQ-G01、REQ-N001
- **工作**：在 E2E-504 的 100 轮完整套件 soak、当前已批准的 `REQ-N001` 总耗时预算均达标且 E2E-505 追踪闭环后，把 `browser-e2e` 设为 required check，再移除阶段性的 `browser-e2e-smoke`；记录维护者如何处理 GitHub 平台故障而不是靠重跑隐藏失败。
- **验收**：任一 P0/P1 展开操作键、断言策略、必要断言键、必要断言类别或 admin-ui 追踪缺口会让 coverage check 失败；一个故意删除单个 operation evidence 的测试 PR 无法合并，恢复后 check 通过。启用前必须附 E2E-501 单轮和 E2E-504 分布对当前已批准总耗时预算的通过结论；只有记录数据而没有预算判定时不得提升。移除 `browser-e2e-smoke` 前必须证明 branch protection 已要求 `browser-e2e` 且该检查在目标分支实际通过，切换过程不能出现无浏览器门禁的空窗；阶段性 smoke 不能用同名成功状态绕过完整门禁。
- **估算**：0.5 天

### E2E-507：更新开发文档和删除旧入口歧义

- **依赖**：E2E-501
- **工作**：同步更新 `docs/development.md`、`docs/development.zh-CN.md` 和需要的 README；说明 Node server E2E 与浏览器 E2E 区别，并记录受支持的 `redis-server`/`redis-cli` 本地前置版本、managed 默认模式、external `REDIS_URL` 模式和 CI service 的责任边界。
- **验收**：所有文档命令从仓库根分别以 managed Redis 和显式 external Redis 实际执行一遍；旧 `test:e2e:smoke:plan` 不再冒充可执行测试。文档不得暗示并行 `redis-integration` job、维护者日常 Redis 或被跳过的重启或 `REQ-F037` 可以满足完整矩阵。
- **估算**：1 天

**M5 收尾验收（2026-12-24）**：[测试入口说明](../development.zh-CN.md#选择端到端测试)覆盖从干净安装启动的 Node 服务端冒烟与浏览器矩阵。根命令已恢复服务端的协议预构建。两种环境各实跑 24 个测试与探针命令，分别核对 `restart`、`resync`、`reaper` 的 `managed` 和 `external` 标记。两次完整矩阵均通过 53 个场景、312 个操作键和 811 条断言。专用外部实例的无关对照键保留，测试前缀清理完成。本地验收不替代 [E2E-506 的托管记录与耗时例外](../reference/browser-e2e-gate.zh-CN.md)。

## 10. M6：Windows、Firefox 与真实站点

### E2E-601：准备受保护 Windows runner

进度见[离线预检和专机验收清单](../operations/windows-browser-runner.zh-CN.md)。调度隔离和实机清理待验证。

- **依赖**：M5
- **需求**：REQ-N020～REQ-N024
- **工作**：创建专用低权限用户、runner group/label、工作目录、浏览器和凭据边界；限制为可信 workflow/SHA。
- **验收**：外部 fork PR 无法调度该 runner；job 后无残留浏览器/profile/token；安全边界有运维文档。
- **估算**：1～2 天

### E2E-602：实现 Windows 编排器

已提供[本机手动加载检查](../development.zh-CN.md#windows-本机浏览器检查)。仅验证编排和清理，受保护 Runner 验收依赖 E2E-601，双端同步留给 E2E-603。

- **依赖**：E2E-601
- **需求**：REQ-F002、REQ-F006、REQ-F050
- **工作**：用非交互 PowerShell/Node 入口构建当前 SHA、创建 profiles、启动浏览器、运行 smoke、打包 artifact 和清理。
- **验收**：从 runner 默认 cwd 完整执行；已存在旧 profile、端口占用和浏览器崩溃都能安全失败并清理本次资源。
- **估算**：2～4 天

### E2E-603：Chrome/Edge 稳定版 smoke

已提供[本机 Chrome 和 Edge 双端同步入口](../development.zh-CN.md#chrome-和-edge-双端同步)。两款稳定版分别验收，受保护 Runner 仍待 E2E-601。

- **依赖**：E2E-006、E2E-602
- **需求**：REQ-F050
- **工作**：按 Phase 0 结论测试当前 commit 构建或签名发布产物；在各自全新 profile、无预热用户激活且确定性媒体初始静音的条件下运行 create/join/share/play/pause/seek/永久倍速。
- **验收**：报告明确包含浏览器版本、被测扩展 artifact SHA、首个远端 play 前的两端静音状态和无 fixture `play()` 审计；Chrome 与 Edge 都分别证明两个播放器对 play、pause、seek 和非 1 倍永久倍速稳定收敛，不把 Playwright Chromium 结果重标为 Chrome/Edge，也不能用其中一个稳定版浏览器的结果替代另一个。
- **估算**：2～4 天

### E2E-604：WSL/Windows 跨时钟场景

已提供[本机跨时钟验证与旧算法负向对照](../development.zh-CN.md#wsl-服务端与-windows-浏览器跨时钟验证)。受保护 Runner 的调度和隔离验收仍依赖 E2E-601。

- **依赖**：E2E-602、E2E-603
- **需求**：REQ-F054、REQ-O006
- **工作**：由 Windows runner 通过 E2E-only WSL launcher 导入当前构建的生产 bootstrap，并利用现有 `ServerBootstrapDependencies.now` 控制服务端逻辑墙钟；Windows 浏览器跑双客户端。每次运行都启动全新的 server 进程、房间和浏览器 profiles，先固定注入 `+D` 直到 `sync:ping` 原始样本与 popup 诊断估计稳定一致，再在 `T >= 2 × CLOCK_SYNC_INTERVAL_MS` 且以毫秒计 `T > D` 的时长内把偏移从 `+D` 线性降到 `0`，其中 `D >= max(5_000ms, 4 × playing 动态位置容差)`。逐个 pong 采集原始 out/in 分量、当前偏移、已发布估计和服务端版本，确认估计滞后当前钟差超过 playing 动态位置容差后，由 owner 在该窗口连续产生 playing 快照并采样两个播放器。不得调整 Windows 或 WSL 系统时钟；注入逻辑必须保证服务端逻辑时间和播放版本单调不减。
- **验收**：测试 oracle 不使用跨钟 timestamp 差；诊断先证明固定偏移下校时已稳定，再证明漂移窗口内“已发布估计减当前原始钟差”的实测滞后超过动态位置容差，且服务端逻辑时间与快照 `serverTime` 从不倒退、actor/seq 持续向前。正确实现须在连续快照期间保持双播放器收敛。用文件备份临时在当前代码中恢复 #210 前的 `estimatedServerNow = localNow + clockOffsetMs`、再减 `playback.serverTime` 补偿后，在全新的进程、房间和 profiles 复现相同校准与漂移；它必须因每个滞后窗口快照都被过度外推而持续超出动态位置容差，固定 `+D`/`-D` 场景中的抵消不算负向失败。还原后重跑通过。若负向对照因 launcher、采样缺失、未形成足量估计滞后、复用旧运行状态或任一服务端版本时间倒退而红，不能算有判别力。
- **估算**：3～4 天

### E2E-605：Firefox WebDriver/XPI adapter

已提供[本机 Firefox 双端入口及权限说明](../development.zh-CN.md#firefox-双端同步)。受保护 Runner 的调度和隔离验收仍依赖 E2E-601。

- **依赖**：E2E-006、E2E-602
- **需求**：REQ-F051
- **工作**：构建 Firefox 目标，在两个隔离 profile 中临时安装 XPI、发现 UUID、配置 Origin；复用 E2E-006 选定的 profile 级代理或 DNS、临时 CA 和回环 HTTPS fixture，打开真实 Bilibili Origin 夹具与 popup，并在无预热用户激活、确定性媒体初始静音的条件下运行包含 create/join/share/play/pause/seek/永久倍速的双客户端核心同步；采集 geckodriver/Marionette、WebDriver 命令/事件、console、event page、截图和可用的 BiDi 网络事件。
- **验收**：断言实际是 `background.scripts` event page 构建；`ws://localhost` 可连接；首个远端 play 前两端均静音且没有 WebDriver/fixture 发起的预热 `play()`；content script/page bridge、分享及 play、pause、seek、非 1 倍永久倍速同步全程只访问本地 fixture，两个播放器都在稳定窗口内收敛；失败 artifact 不依赖或伪造 Playwright `trace.zip`；公网回退、证书绕过或错误 Chrome manifest 均必须失败，结束后系统 hosts/信任库保持不变。
- **估算**：3～5 天

### E2E-606：真实站点公开页面 canary

工具已随 [#357](https://github.com/sky1wu/Bili-SyncPlay/pull/357) 合入。普通视频通过，活动页跳转后 404，番剧在分享检查时出现登录面板重叠。后两项仍待线上验收。

[Chrome 手动巡检入口与结果判定](../development.zh-CN.md#真实-bilibili-公开页面巡检)。离线夹具与外部阻塞均不计作线上通过。

- **依赖**：E2E-603；Firefox 可后接
- **需求**：REQ-F052、REQ-F053
- **工作**：选择稳定公开普通视频、番剧和 festival 页面；验证注入、身份、分享和最小播放动作。
- **验收**：请求低频串行；页面前置失败能区分 `external-blocked`；测试不处理验证码、不绕风控。
- **估算**：2～4 天

### E2E-607：可选登录场景

- **依赖**：E2E-601、E2E-606
- **需求**：REQ-F052、REQ-N022、REQ-N023
- **工作**：建立专用测试账号和临时登录 profile 注入流程，覆盖两种稍后再看页面和昵称上报。
- **验收**：无凭据时明确跳为受控未配置，而非通过；凭据不进入日志/artifact；验证码出现时标外部阻塞。
- **估算**：2～3 天，不含账号外部审批

### E2E-608：定时、告警和发布门禁

[私有控制端入口、每日计划和发布前判定](../operations/browser-health.zh-CN.md)已提供离线演练。接入受保护调度、专机销毁回执和发布产物验证依赖 E2E-601。公开仓库未注册自托管机器，现有发布工作流未切换。

- **依赖**：E2E-603～E2E-606；E2E-607 仅在专用登录凭据已配置时条件接入，不是硬依赖
- **需求**：REQ-G05、REQ-G07、需求规格第 8 节
- **工作**：配置每日 stable browser、每日公开页面 live canary、tag 前必需矩阵；实现 `passed/product-failed/external-blocked` 摘要和连续失败告警。专用登录凭据存在时才把 E2E-607 加入对应定时/tag 矩阵，未配置时明确报告该可选能力而不阻塞公开页面和稳定版浏览器门禁。
- **验收**：runner 离线、产品失败和 Bilibili 阻塞产生不同告警；发布流程不会把必需场景的 `external-blocked` 自动当通过，也不会因合法未配置的可选登录场景永久阻塞。凭据存在时 E2E-607 失败仍阻断其已声明进入的发布矩阵，不能因“可选”跳过已配置能力。
- **估算**：2～3 天

## 11. M7：状态模型与长期治理

### E2E-701：实现有界状态模型

[双端模型与重放](../development.zh-CN.md#有界双端状态模型)沿用操作目录、真实扩展和逐组证据检查。模型报告仅作诊断，不改变 53 场景的门禁分母。

- **依赖**：M3、M5
- **需求**：REQ-G04、需求规格第 9 节
- **工作**：实现状态、操作前置条件、后置条件、最大步数和 seed 重放。
- **验收**：同 seed 重放同一操作序列；非法操作不生成；失败摘要完整展示最短已知复现序列。
- **估算**：4～6 天

### E2E-703：建立 fixture 漂移流程

[站点变化处理流程](../operations/browser-fixtures.zh-CN.md)列出责任人、响应时限、脱敏证据和双向回归要求。

- **依赖**：E2E-606
- **工作**：真实站点失败时先分类 DOM 漂移、产品回归或外部阻塞；最小化更新 fixture contract，并为新信号补单元/E2E。
- **验收**：有 runbook、owner 和响应目标；fixture 更新不能只改 selector 让测试变绿，必须解释对应线上变化。
- **估算**：1 天

### E2E-704：建立稳定性和耗时预算

[托管周报和私有端滚动统计](../operations/browser-health.zh-CN.md)分别记录首轮与外部结果。以实际任务编号追踪超时和失败，私有端无样本时不得认定可用。

- **依赖**：E2E-504、E2E-608
- **需求**：REQ-N001
- **工作**：按周汇总时长、harness flake、product failure、external block、artifact 大小和 runner 可用性。
- **验收**：超过预算会告警并创建可追踪事项；不得通过无限增加 retry 或 timeout 消除指标。
- **估算**：1～2 天

## 12. 每个实现 PR 的完成定义

每个 PR 至少满足：

- 任务条目的代码、测试、文档和需求追踪均更新。
- 修改后的文件已逐段重读，确认实际写入。
- 新测试在正确实现上通过，在安全移除其守护行为后因预期原因失败。
- 从仓库根执行新增/修改的完整流程命令；记录 cwd、输入、退出码和 artifact。
- 不遗留浏览器进程、临时 profile、监听端口和测试服务端。
- 先执行最小相关验证，再在 commit 前按仓库要求完整执行：

```bash
npm run format:check && npm run lint && npm run typecheck && npm run build && npm test && npm run audit
```

- 涉及浏览器 E2E 的 PR 额外执行已经实现的对应命令，例如：

```bash
npm run test:e2e:browser:smoke
# npm run test:e2e:browser  # M5
```

[M2 冒烟命令](../development.zh-CN.md#m2-双端冒烟测试)已可运行。完整命令留待 E2E-501，不以 smoke 代替完整矩阵。

## 13. 总体估算

| 范围                              | 任务数 | 逐项估算之和（人日） |
| --------------------------------- | -----: | -------------------: |
| M0～M2 可执行双客户端 smoke       |     25 |               37～55 |
| M3～M5 操作矩阵、后台和 CI 硬门禁 |     20 |           43.5～68.5 |
| M6 Windows、Firefox、真实站点     |      8 |               17～29 |
| M7 状态模型与治理                 |      3 |                 6～9 |
| 合计                              |     56 |         103.5～161.5 |

按各任务标注的人日相加，包含可选登录场景。并行开发可缩短日历工期。估算不含 Bilibili 测试账号审批、购买/准备专用 Windows 机器、浏览器厂商行为变化造成的额外适配。M2 完成后可先把 smoke 作为本地或非 required CI 信号投入使用；PR 硬门禁仍必须等待 M3～M5 的范围与稳定性条件全部满足。
