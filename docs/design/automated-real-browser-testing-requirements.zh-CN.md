# 自动化实机测试：需求规格

**M5 已启用 `main` 的 `browser-e2e` 必需检查，冒烟场景在完整矩阵内先执行。** 参见[运行指南](../development.zh-CN.md#m5-完整浏览器检查)。

**基线：`7e43f0f`（#335）。** 本文描述目标测试能力，不表示当前仓库已经具备这些能力。实现前后都应对照当前源码、浏览器支持范围和 CI 配置复核本文中的路径与命令。

相关文档：

- [技术设计](./automated-real-browser-testing-design.zh-CN.md)
- [实施任务](./automated-real-browser-testing-tasks.zh-CN.md)
- [架构概览](../architecture.zh-CN.md)
- [开发指南](../development.zh-CN.md)

## 1. 背景

现有单元、组件、WebSocket、Redis 测试和浏览器基准承担不同职责。判断覆盖范围时要区分以下入口。

- 根脚本 `npm run test:e2e` 只调用 server workspace 的 `test/e2e-smoke.test.ts`；该测试用 Node WebSocket 客户端验证房间协议，不启动浏览器。
- `npm run test:e2e:browser:smoke` 运行建房至离房、1.5 倍速中途加入两个真实双端场景。已移除只打印计划的 `test:e2e:smoke:plan`。
- [`npm run bench:weak-network`](../development.zh-CN.md#双端弱网测试) 已在两个独立 Chromium 中加载真实扩展，使用本地视频页和服务端测试正常播放、延迟突增、积压、持续延迟、抖动及正常网络下的播放控制。它直接发送 `popup:*` 消息，放宽自动播放策略，记录偏差和恢复时间，未按偏差或恢复超时判失败。
- `npm run bench:browser-spike` 执行隔离的 Chromium 可行性验证，见[实测范围](./automated-real-browser-testing-design.zh-CN.md#m0-验证结果)。
- `npm run test:e2e:infra` 校验基础设施与 `room.create` 的实际执行证据。316 个操作键是目录总数。M2 两个场景合计核验 11 个不同的操作键。
- `npm run test:e2e:browser:pages` 运行弹窗、九类页面与导航场景。105 个键与 M2 有交集，跨套件汇总时须按操作键去重。
- `npm run test:e2e:browser:resilience` 运行双向控制、弱网、并发、重连和双节点故障场景。62 个键中有 4 个与 M2 重叠。前三套合计 169 个不同操作键。
- `npm run test:e2e:browser:admin` 验证另外 147 个管理端与公告操作键。
- `npm run test:e2e:browser` 统一运行四套场景并按本次执行组核验完整目录。
- GitHub Actions 的 `verify` 构建 Chrome/Edge 与 Firefox 目标。`browser-e2e` 是 `main` 的必需检查，先运行两条冒烟流程，再运行页面、故障恢复和管理端场景。`browser-spike` 单独验证可行性。

本提案要让以下链路从真实用户入口跑通，并在接收端未收敛或产生反向回声时自动判失败。

```text
popup → background → WebSocket server → background → content script → HTMLVideoElement
```

本需求用于补齐这一层，并把“覆盖所有用户操作”约束为可枚举、可审计和可持续维护的操作目录，而不是承诺穷举无限的操作排列。

## 2. 术语

| 术语             | 定义                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| 确定性浏览器 E2E | 加载真实扩展构建产物、运行真实浏览器进程和真实服务端，但由测试夹具提供可控 Bilibili 页面、媒体和 API 响应的测试。 |
| Windows 实机测试 | 在专用 Windows 物理机或隔离 Windows VM 中运行浏览器；本项目优先复用“WSL 服务端 + Windows 浏览器”的现有测试台。    |
| 真实站点巡检     | 访问线上 `www.bilibili.com`，验证内容脚本仍可注入并识别真实播放器和 SPA 导航。                                    |
| 硬门禁           | 失败时阻止 PR 合并或发布。                                                                                        |
| 软门禁           | 失败时保留失败结论、产生告警和诊断材料，但不因第三方服务波动自动阻止合并。                                        |
| 操作覆盖         | 操作目录中的每个操作至少有正向、拒绝/错误或恢复场景，并验证用户可见结果。                                         |
| 状态转换覆盖     | 对房间、共享源、页面身份、连接和播放状态的关键转换建立断言。                                                      |

## 3. 目标

### 3.1 核心目标

- **REQ-G01**：每个涉及运行时代码的 PR 必须自动执行确定性浏览器 E2E，并以硬门禁运行。
- **REQ-G02**：测试必须使用生成 `extension/dist` 或 `extension/dist-firefox` 的同一生产构建链路，并加载其 run-scoped 不可变副本；不得用重新实现的假扩展替代，也不得让浏览器直接依赖会被并发构建改写的共享目录。
- **REQ-G03**：测试必须至少同时运行房主和成员两个隔离客户端，覆盖完整双向同步链路。
- **REQ-G04**：当前产品公开支持、会触发不同产品状态或查询参数的独立用户操作必须进入带稳定 ID 的操作目录，且能从测试报告追溯到用例。仅入口手势不同但走同一行为路径的操作可以共用键；不同筛选字段、排序字段与方向、自动刷新、详情开关或设置写入不得压成一个泛化键。
- **REQ-G05**：Chrome/Edge/Firefox 与真实 Bilibili 页面兼容性必须有独立巡检，不得把 Chromium 夹具测试的通过解释为所有浏览器和线上页面均已验证。
- **REQ-G06**：失败结果必须携带足够材料，使维护者无需在同一台机器上立即复现也能定位失败发生在哪一跳。
- **REQ-G07**：真实站点、真实账号、真实浏览器自动更新造成的外部波动不得污染确定性硬门禁。

### 3.2 成功标准

项目达到以下状态时，视为本能力建设完成：

1. 拟设为 PR required check 的完整确定性 Chromium P0/P1 与 admin-ui 真实客户端套件连续运行 100 次，测试基础设施自身导致的失败不超过 1 次；产品缺陷导致的真实失败不计为基础设施不稳定。
2. 第 5.1 节优先级表中的所有 P0、P1 操作均有自动化用例，并具备符合其权威断言策略的实际证据；`peer-sync` 操作不得用服务端状态冒充接收端结果，`peer-sync-strict` 操作必须同时验证发起端、真实接收端和稳定窗口。
3. Chrome/Edge/Firefox 核心 smoke 与真实站点 canary 均有最近 24 小时内的可见结果；发布时必须有目标发布产物对应的结果。
4. 任一失败都能取得 Playwright trace 或对应浏览器驱动的等价诊断、截图、各上下文控制台日志、服务端日志以及场景元数据。
5. 仓库文档明确区分“确定性浏览器 E2E 通过”“Windows 实机通过”“真实 B 站通过”，不再以一个笼统的 `E2E passed` 代替三者。

## 4. 范围

### 4.1 用户角色

- 房主：创建房间、分享视频、驱动播放状态。
- 普通成员：加入/离开房间、跟随共享视频、发起被允许的播放操作。
- 管理员：登录管理后台、查看状态并执行房间治理操作。

### 4.2 浏览器与页面

浏览器范围与当前产品声明一致：

- Chromium 自动化基线，用于每个 PR 的确定性扩展 E2E。
- 当前稳定版 Chrome、Edge，用于 Windows 实机巡检。
- Firefox 121+ 的当前稳定版，用于 Firefox 构建和 event page 运行时巡检。

按 [manifest](../../extension/public/manifest.json) 的注入范围和[共享视频解析规则](../../packages/protocol/src/video-ref.ts)划分九类页面。清单里的通配符只决定脚本是否注入，分享还需验证视频身份。

- `video` 对应 `/video/*`，覆盖普通视频和多 P。
- `bangumi` 对应 `/bangumi/play/*`，分别验证 `ep` 和 `ss`。
- `festival` 对应 `/festival/*`，以页面快照识别 `bvid + cid`。
- 列表页取两个前缀 `/list/`、`/medialist/play/` 与三种路径段 `watchlater`、`ml<收藏夹 ID>`、`<数字 mid>` 的六种组合。操作键以 `watchlater`、`favorites`、`collection` 区分稍后再看、收藏夹和 UP 主合集，以 `-list`、`-medialist` 区分入口。
  每种组合都验证带 `bvid` 的正例与缺少 `bvid` 的反例，后者的地址栏不能单独提供可分享身份。

跨页面验证 SPA 自动连播、身份切换和非共享页面的本地浏览隔离。

### 4.3 不在范围内

- Safari 和移动端浏览器；它们目前就是产品非目标。
- 自动化 Bilibili 登录、验证码、风控绕过或账号注册。
- 视频内容、弹幕、广告、推荐算法和 CDN 可用性本身。
- 人耳对声音同步质量的主观判断；自动化只验证播放器状态和可量化时间差。
- 所有操作的无限排列、所有浏览器历史版本及所有网络故障组合。
- 以 UI 自动化替代现有单元、协议、Redis、多节点和负载测试。

## 5. 功能需求

### 5.1 用户操作优先级与稳定键

本节的优先级表和操作键表共同构成覆盖门禁的唯一权威输入；实施阶段必须直接解析或等价复刻此映射，不得从场景名称猜测优先级，也不得只用需求 ID 代替操作键。

| 优先级 | 含义                         | 需求 ID                                                                                        |
| ------ | ---------------------------- | ---------------------------------------------------------------------------------------------- |
| P0     | 每个运行时代码 PR 的核心门禁 | `REQ-F010`～`REQ-F014`、`REQ-F020`～`REQ-F023`、`REQ-F030`～`REQ-F031`                         |
| P1     | 确定性全量矩阵               | `REQ-F015`～`REQ-F018`、`REQ-F024`～`REQ-F029`、`REQ-F032`～`REQ-F037`、`REQ-F040`～`REQ-F045` |

`REQ-F001`～`REQ-F006` 是测试编排约束，`REQ-F050`～`REQ-F054` 是浏览器/环境矩阵约束；它们仍须逐条追踪，但不属于用户操作优先级表。

本版目录展开为 **316 个操作键**，其中 P0 为 94 项，P1 为 222 项。下表是按需求分组的核对数。操作键与测试用例并非一一对应，实际覆盖率按第 9 节的执行证据计算。

| 需求分组             |  P0 |  P1 | 合计 |
| -------------------- | --: | --: | ---: |
| Popup、建房和分享    |  18 |  13 |   31 |
| 页面、播放和导航     |  70 |  44 |  114 |
| 房间与连接生命周期   |   6 |  18 |   24 |
| 管理后台及联动客户端 |   0 | 147 |  147 |

操作键使用小写点分名称并长期稳定。同一需求可以占多行，每行最右列的策略适用于该行的全部展开键。下表中的 `{a,b}` 表示必须展开成两个独立键；多组花括号取笛卡尔积。例如 `playback.user.{play,pause}` 展开为 `playback.user.play` 和 `playback.user.pause`。同一页面上会改变不同查询字段、排序字段、刷新策略或持久化设置的控件必须使用独立键，不能用一个 `filter`、`toggle` 或 `settings-popover` 键概括。运行证据必须携带完全展开后的单个键，花括号、通配符、前缀或仅有需求 ID 的证据一律不计覆盖。

| 需求 ID  | 必须独立核验的操作键展开式                                                                                                                                                                                                | 权威断言策略              |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| REQ-F010 | `popup.server-url.reject-invalid`                                                                                                                                                                                         | `local-visible`           |
| REQ-F010 | `popup.advanced-info.{open,close}`                                                                                                                                                                                        | `local-visible`           |
| REQ-F010 | `popup.server-url.{save-ws,save-wss,adjust-default,adjust-trim,reconnect-after-change}`                                                                                                                                   | `server-roundtrip`        |
| REQ-F011 | `room.copy-invite`                                                                                                                                                                                                        | `local-visible`           |
| REQ-F011 | `room.{create,join-button,join-enter,leave}`                                                                                                                                                                              | `server-roundtrip`        |
| REQ-F012 | `share.no-room.cancel-create`                                                                                                                                                                                             | `local-visible`           |
| REQ-F012 | `share.no-room.confirm-create`                                                                                                                                                                                            | `server-roundtrip`        |
| REQ-F013 | `share.replace.cancel`                                                                                                                                                                                                    | `local-visible`           |
| REQ-F013 | `share.replace.confirm`                                                                                                                                                                                                   | `peer-sync`               |
| REQ-F014 | `share.open-shared-video`                                                                                                                                                                                                 | `local-visible`           |
| REQ-F015 | `popup.page-share-button.{enable,disable,persist-popup,persist-reload}`                                                                                                                                                   | `local-visible`           |
| REQ-F016 | `clipboard.{copy-log,copy-invite}`                                                                                                                                                                                        | `local-visible`           |
| REQ-F017 | `popup.failure.server-rejected`                                                                                                                                                                                           | `server-roundtrip`        |
| REQ-F017 | `popup.failure.{connecting-disabled,room-pending-disabled,invalid-invite}`                                                                                                                                                | `local-visible`           |
| REQ-F018 | `popup.bootstrap.{restore-settings,close-before-ready,init-error}`                                                                                                                                                        | `local-visible`           |
| REQ-F020 | `page.{video,bangumi,festival,watchlater-list,watchlater-medialist,favorites-list,favorites-medialist,collection-list,collection-medialist}.share`                                                                        | `peer-sync`               |
| REQ-F020 | `page.{video,bangumi,festival,watchlater-list,watchlater-medialist,favorites-list,favorites-medialist,collection-list,collection-medialist}.{inject,resolve-identity,resolve-title,mount-share-button}`                   | `local-visible`           |
| REQ-F021 | `playback.user.{play,pause,seek,set-rate,hold-fast-forward}`                                                                                                                                                              | `peer-sync-strict`        |
| REQ-F021 | `playback.member.{play,pause,seek,set-rate}`                                                                                                                                                                              | `peer-sync-strict`        |
| REQ-F022 | `playback.remote-event.{play,pause,seeking,seeked,ratechange,waiting,stalled,canplay,playing,timeupdate,ended}`                                                                                                           | `peer-sync-strict`        |
| REQ-F023 | `playback.converge.{playing-state,playing-rate,playing-position,paused-position,seeked-position}`                                                                                                                         | `peer-sync-strict`        |
| REQ-F024 | `share.cross-video-open`                                                                                                                                                                                                  | `peer-sync`               |
| REQ-F024 | `playback.late-readiness.{metadata,canplay}`                                                                                                                                                                              | `peer-sync`               |
| REQ-F025 | `navigation.auto-next.{owner-updates-share,peer-no-takeover}`                                                                                                                                                             | `peer-sync`               |
| REQ-F026 | `navigation.non-shared.{load-paused,manual-local-play,no-room-write}`                                                                                                                                                     | `peer-sync`               |
| REQ-F027 | `navigation.identity.{history-back,history-forward,spa,rapid-switch,multi-p,festival,bangumi-ep,bangumi-ss,watchlater-list,watchlater-medialist,favorites-list,favorites-medialist,collection-list,collection-medialist}` | `local-visible`           |
| REQ-F028 | `page-ui.{toast,share-button-drag,fullscreen-mount,fullscreen-exit-remount}`                                                                                                                                              | `local-visible`           |
| REQ-F028 | `page-ui.settings-popover.{open,close,quick-disable}`                                                                                                                                                                     | `local-visible`           |
| REQ-F029 | `playback.weak.{spike,backlog,sustained,jitter,periodic}`                                                                                                                                                                 | `peer-sync-strict`        |
| REQ-F029 | `playback.weak.{owner,member}.{pause,resume,seek,set-rate}`                                                                                                                                                               | `peer-sync-strict`        |
| REQ-F029 | `playback.relay.{clock-step,connection-reset}`                                                                                                                                                                            | `peer-sync-strict`        |
| REQ-F030 | `room.late-join.shared-video`                                                                                                                                                                                             | `peer-sync`               |
| REQ-F030 | `room.late-join.playback-age`                                                                                                                                                                                             | `peer-sync-strict`        |
| REQ-F031 | `room.member.{join,leave}`                                                                                                                                                                                                | `peer-sync`               |
| REQ-F031 | `room.reconnect.auto-reuse-identity`                                                                                                                                                                                      | `server-roundtrip`        |
| REQ-F031 | `room.leave.explicit-no-reuse`                                                                                                                                                                                            | `server-roundtrip`        |
| REQ-F032 | `background.terminate.{recover-popup,recover-room}`                                                                                                                                                                       | `server-roundtrip`        |
| REQ-F032 | `background.terminate.recover-message`                                                                                                                                                                                    | `peer-sync`               |
| REQ-F033 | `recovery.{browser-offline-online,server-restart,tab-reload,shared-tab-close}`                                                                                                                                            | `peer-sync`               |
| REQ-F033 | `recovery.rejoin-full`                                                                                                                                                                                                    | `peer-sync-strict`        |
| REQ-F034 | `concurrency.{near-simultaneous-authority,reject-late-old-actor}`                                                                                                                                                         | `peer-sync`               |
| REQ-F034 | `concurrency.{seek-vs-progress,switch-room}`                                                                                                                                                                              | `peer-sync-strict`        |
| REQ-F035 | `ownership.{owner-leave,owner-reconnect,new-member-join,first-resync-publish-retry}`                                                                                                                                      | `peer-sync`               |
| REQ-F036 | `browser.exit.no-session-recovery`                                                                                                                                                                                        | `server-observed-visible` |
| REQ-F037 | `reaper.failed-first-announcement.retry-converge`                                                                                                                                                                         | `peer-sync`               |
| REQ-F040 | `admin.auth.{login-success,login-failure,session-expire,logout,restore-retry}`                                                                                                                                            | `server-roundtrip`        |
| REQ-F041 | `admin.navigation.{overview,rooms,events,audit,config,announcement}`                                                                                                                                                      | `local-visible`           |
| REQ-F041 | `admin.page.rooms.selection.{select,clear}`                                                                                                                                                                               | `local-visible`           |
| REQ-F041 | `admin.page.rooms.detail.close`                                                                                                                                                                                           | `local-visible`           |
| REQ-F041 | `admin.page.events.detail.{open,close}`                                                                                                                                                                                   | `local-visible`           |
| REQ-F041 | `admin.page.audit.request-json.{open,close}`                                                                                                                                                                              | `local-visible`           |
| REQ-F041 | `admin.page.{overview,rooms,events,audit}.auto-refresh.disable`                                                                                                                                                           | `local-stable`            |
| REQ-F041 | `admin.page.{overview,config,announcement}.{load,refresh,error-retry}`                                                                                                                                                    | `server-roundtrip`        |
| REQ-F041 | `admin.page.{rooms,events,audit}.{load,refresh,error-retry}`                                                                                                                                                              | `server-roundtrip`        |
| REQ-F041 | `admin.page.{overview,rooms,events,audit}.auto-refresh.enable`                                                                                                                                                            | `server-roundtrip`        |
| REQ-F041 | `admin.page.rooms.filter.{keyword,status,include-expired}`                                                                                                                                                                | `server-roundtrip`        |
| REQ-F041 | `admin.page.rooms.sort.{created-at,last-active-at,member-count}.{asc,desc}`                                                                                                                                               | `server-roundtrip`        |
| REQ-F041 | `admin.page.rooms.pagination.{change-page,change-page-size}`                                                                                                                                                              | `server-roundtrip`        |
| REQ-F041 | `admin.page.rooms.detail.open`                                                                                                                                                                                            | `server-roundtrip`        |
| REQ-F041 | `admin.page.events.filter.{event,room-code,session-id,remote-address,origin,result,time-range,include-system}`                                                                                                            | `server-roundtrip`        |
| REQ-F041 | `admin.page.events.pagination.{change-page,change-page-size}`                                                                                                                                                             | `server-roundtrip`        |
| REQ-F041 | `admin.page.audit.filter.{actor,action,target-id,target-type,result,time-range}`                                                                                                                                          | `server-roundtrip`        |
| REQ-F041 | `admin.page.audit.pagination.{change-page,change-page-size}`                                                                                                                                                              | `server-roundtrip`        |
| REQ-F042 | `admin.governance.{close-room,expire-room,clear-shared-video,kick-member,disconnect-session}.cancel`                                                                                                                      | `local-stable`            |
| REQ-F042 | `admin.governance.batch.{close-room,expire-room}.cancel`                                                                                                                                                                  | `local-stable`            |
| REQ-F042 | `admin.governance.batch.result.close`                                                                                                                                                                                     | `local-stable`            |
| REQ-F042 | `admin.governance.{close-room,expire-room,clear-shared-video,kick-member,disconnect-session}.{confirm,reason,success}`                                                                                                    | `server-roundtrip`        |
| REQ-F042 | `admin.governance.batch.{close-room,expire-room}.{confirm,reason,success,partial-failure}`                                                                                                                                | `server-roundtrip`        |
| REQ-F043 | `admin.client-observe.{close-room,expire-room,clear-shared-video,kick-member}`                                                                                                                                            | `peer-sync`               |
| REQ-F043 | `admin.client-observe.batch.{close-room,expire-room}`                                                                                                                                                                     | `peer-sync`               |
| REQ-F043 | `admin.client-observe.disconnect-session.{clear-room,stop-reconnect,show-error}`                                                                                                                                          | `peer-sync`               |
| REQ-F044 | `admin.authorization.{viewer,operator,admin}.ui-visibility`                                                                                                                                                               | `local-visible`           |
| REQ-F044 | `admin.authorization.viewer.server-rejection`                                                                                                                                                                             | `server-roundtrip`        |
| REQ-F044 | `admin.authorization.{operator,admin}.server-success`                                                                                                                                                                     | `server-roundtrip`        |
| REQ-F045 | `admin.announcement.poll`                                                                                                                                                                                                 | `server-roundtrip`        |
| REQ-F045 | `admin.announcement.{publish,replace,withdraw}.{confirm,success}`                                                                                                                                                         | `server-roundtrip`        |
| REQ-F045 | `admin.announcement.withdraw.reason`                                                                                                                                                                                      | `server-roundtrip`        |
| REQ-F045 | `admin.announcement.publish.{info,warning,with-schedule,without-schedule}`                                                                                                                                                | `server-roundtrip`        |
| REQ-F045 | `admin.announcement.{publish,replace,withdraw}.cancel`                                                                                                                                                                    | `local-stable`            |
| REQ-F045 | `admin.announcement.reject.{empty,missing-expiry,past-expiry,over-limit}`                                                                                                                                                 | `local-stable`            |
| REQ-F045 | `announcement.dismiss.{popup,page}`                                                                                                                                                                                       | `local-stable`            |
| REQ-F045 | `announcement.observe.{info,warning,replace,withdraw,expire,late-join}`                                                                                                                                                   | `peer-sync`               |

每种策略给出最低证据要求，具体操作可以增加必要断言。服务端接受或拒绝请求只能提供 `server-result`。播放场景的 `peer-result` 必须来自另一浏览器的真实播放器，公告与治理场景则来自实际接收扩展的 UI。

| 策略                      | 最低证据要求                                                          |
| ------------------------- | --------------------------------------------------------------------- |
| `local-visible`           | `initiator-visible`                                                   |
| `local-stable`            | `initiator-visible`、`stability-window`                               |
| `server-roundtrip`        | `initiator-visible`、`server-result`                                  |
| `server-observed-visible` | 重启后的 `initiator-visible`、`server-result`、`stability-window`     |
| `peer-sync`               | `peer-result` 以及 `initiator-visible`、`stability-window` 中至少一项 |
| `peer-sync-strict`        | `initiator-visible`、`peer-result`、`stability-window`                |

管理页面必须检查操作实际驱动的每条查询。加载、手动刷新、失败重试和启用自动刷新都要观察后续请求。关闭自动刷新后，至少等待一个完整刷新周期加调度容差，并逐条证明没有相应请求。

- overview 同时检查 overview 和 readyz。
- rooms 在详情抽屉打开时同时检查列表和详情。
- events、audit 和 config 分别检查对应的数据请求。
- 公告页的加载、刷新、失败重试及固定轮询分别检查 `/api/admin/announcement`，该页没有自动刷新开关。

每个展开后的操作键必须被上表的策略表达式恰好匹配一次，并在机器可读清单中声明相同的 `assertionPolicy`、非空 `requiredAssertionKeys`、每个断言键的固定类别以及 `requiredAssertionCategories`。缺少策略、重复匹配或 catalog 与上表策略不一致都必须使检查失败；同一操作的一条断言不能替另一条断言或另一类别，也不能替另一操作贡献覆盖。需求 ID 只用于双向追踪和汇总，不是 coverage 主键。

### 5.2 测试编排

- **REQ-F001**：测试运行器必须从仓库根目录通过一个稳定 npm 脚本启动，脚本负责构建前置产物、启动运行时依赖、运行用例和清理资源。完整矩阵所需 Redis 必须由 coordinator 启动受管本地进程，或通过显式 `REDIS_URL` 接受外部实例后完成健康检查和隔离；Redis 缺失时 `recovery.server-restart` 和 `REQ-F037` 均须报错。
- **REQ-F002**：每个测试场景必须使用唯一临时目录、唯一服务端端口和隔离浏览器 profile；不得读取或写入维护者的日常浏览器 profile。浏览器启动前必须把构建产物的默认服务端地址指向本次运行独占的回环 bootstrap sink，并在本轮独占目录中完成隔离构建和校验，启动后产物保持不变；并发场景不得从会被其他构建删除或覆盖的 `extension/dist*` 直接运行。禁止新 profile 先尝试连接日常开发用的 `ws://localhost:8787` 或其他外部服务。确定性同步场景的合成媒体必须自页面解析起就同时设置 HTML `muted` 属性和 `HTMLMediaElement.muted = true`，在 content script 绑定及首个远端 play 之前逐端断言该前置条件；浏览器 fixture 不得预先直接调用 `play()`、注入虚假用户激活或用关闭自动播放策略的启动参数给全新 profile 暖场。另用独立的有声媒体诊断场景保留默认浏览器策略下的自动播放拒绝和错误日志，不得因主流程静音而吞掉 `play()` rejection。
- **REQ-F003**：房主和成员必须运行在不同浏览器上下文中，`chrome.storage.session`、cookie、tab、service worker 和页面历史互不共享。
- **REQ-F004**：服务端必须从操作系统分配可用端口，并仅放行本次测试发现的扩展 Origin；不得为 Chromium 确定性测试打开缺失 Origin 的开发豁免。
- **REQ-F005**：测试必须通过用户可用入口设置服务端地址、创建/加入房间和分享视频。纯渲染/输入场景可用扩展页 URL 打开 popup；依赖活动 Bilibili tab 的分享、打开共享视频等场景必须用真实 action popup 或等价且不改变活动 tab 的浏览器入口。不得直接写入内部 store 来跳过行为路径。
- **REQ-F006**：用例完成后必须等待服务端、浏览器和临时媒体服务器真实退出；清理超时应使运行失败并保留诊断材料。

### 5.3 Popup 操作目录

- **REQ-F010**：通过真实 summary 打开和关闭承载服务器地址的高级信息面板，关闭后面板内容必须重新隐藏。尝试保存合法及非法 `ws://` / `wss://` 服务端地址，并分别验证空白值回退到后端默认地址、带首尾空格的合法地址被裁剪时，输入框回填调整后的值并显示包含该值的“已调整”反馈；两种调整路径、普通合法保存、错误和重连行为不得互相替代。
  对需要 `server-roundtrip` 的地址操作，保存后用建房或入房触发连接。`adjust-default` 先保存非默认地址，再留空恢复默认值，只在本轮专用默认地址上观察预期探测和明确拒绝，`adjust-trim` 必须成功连接裁剪后的地址。已入房换址时使用同一后端的另一端口，证明旧连接关闭、新地址握手并重新入房。
- **REQ-F011**：创建房间、复制邀请串、使用按钮或 Enter 加入房间、显式离开房间。
- **REQ-F012**：在未入房时分享当前视频，覆盖确认创建和取消两条路径。
- **REQ-F013**：房间已有其他共享视频时，覆盖确认替换和取消替换两条路径。
- **REQ-F014**：打开共享视频，验证活动标签页导航到规范化共享 URL。
- **REQ-F015**：开关页内分享按钮，并验证设置跨 popup 重开和页面重载保持。
- **REQ-F016**：复制日志和邀请串时验证剪贴板文本，不只验证按钮样式。
- **REQ-F017**：连接中、房间操作 pending、非法邀请串和服务端拒绝场景必须验证控件禁用和错误反馈。
- **REQ-F018** 冷启动时延迟设置恢复，确认保存及房间控件在首份已恢复状态前不可操作。首屏必须显示已保存的服务端地址与页内按钮设置。分别验证初始化期间关闭 popup 不会挂接已断开的端口、初始化失败能显示错误。

### 5.4 页面与播放操作目录

- **REQ-F020**：对每一种受支持页面，验证 content script 注入、视频身份解析、标题解析、页内分享按钮挂载和分享成功。
- **REQ-F021**：在正常网络下分别由房主和普通成员发起播放、暂停、seek 和永久倍速修改，逐项检查对端结果。`playback.user` 对应房主，`playback.member` 对应普通成员。另须让操作者在一个尚未结束的 rate-only soft apply 纠偏会话中，通过真实键盘事件长按再释放 ArrowRight，走 Bilibili 临时 3× 快进路径而不是直接写 `HTMLVideoElement`：发起端在按住期间可见 3×、释放后恢复纠偏会话保存的倍率；该手势产生且被服务端接受的播放快照必须始终携带快进前的房间基础倍速，不能携带 3× 或纠偏临时倍率，但 `currentTime` 的前向推进必须到达另一成员。另一成员须在基础倍速不受污染的同时跟进该位置，并在稳定窗口内与发起端恢复到相同基础倍速；永久 `set-rate` 不能替代此操作的任一证据。
- **REQ-F022**：验证远端应用产生的 `play`、`pause`、`seeking`、`seeked`、`ratechange`、`waiting`、`stalled`、`canplay`、`playing`、`timeupdate` 和 `ended` 事件不会形成无界回声广播。
- **REQ-F023**：验证处于播放态时双方最终播放状态和倍速一致，位置误差进入统一 E2E 容差；暂停/seek 后使用更严格的静态位置容差。
- **REQ-F024** 共享另一个视频时，接收端应打开正确页面。分别延迟元数据和可播放数据，等初始化保护结束后让房主连续跳到 5 秒和 10 秒。接收端收到最新位置后立即放行加载，期间不得回写旧值。双方与房间须稳定暂停在 10 秒。
- **REQ-F025**：验证共享者自动连播下一视频会更新房间共享源；非共享者不会抢占分享所有权。
- **REQ-F026**：验证成员主动浏览到非共享视频时“加载即暂停、允许随后手动本地播放”，且本地播放不回写房间。
- **REQ-F027** 验证历史前进和后退、SPA 跳转、快速切换、多 P 及六种列表入口。按[地址栏权威性规则](../reference/invariants.zh-CN.md)构造两组相反的陈旧数据。`ep` 路由已更新但高亮项、缓存、页面标题仍指向前集时，分享不得沿用旧身份或标题。`ss` 和 festival 地址未变但播放器已经切集时，须采用新页面快照。
- **REQ-F028** 验证 toast、分享按钮拖动及设置浮层的打开、正常关闭和快捷停用。正常关闭后按钮仍可用，快捷停用须写入设置。启用分享按钮后进入原生全屏，`page-ui.fullscreen-mount` 须证明按钮已卸载，新触发的 toast 出现在 `document.fullscreenElement` 下。真实退出后，`page-ui.fullscreen-exit-remount` 须证明按钮回到 `document.body` 且能打开浮层，新 toast 在普通容器可见，旧提示宿主不再挂在播放器上。播放器本身可以继续留在 DOM。两次转换独立取证。
- **REQ-F029** 弱网下验证连续播放和主动操作。五种延迟场景各自记录实际命中的播放帧、双端偏差、恢复时间及非用户触发的跳转和倍速变化。`periodic` 在两端下行同步注入两个 10.5 秒周期，每轮前 4.45 秒将播放消息保序延迟 3.2 秒。每端每轮须观测到积压和正常投递。连续播放与恢复期间逐端比较相邻样本，任何一端倒退超过 1 秒即失败。另在受控延迟下由两端分别发起暂停、继续、跳转和永久倍速修改。逐项验证接收端、恢复后的稳定窗口和回声上限。协议 v6 另测延迟变化叠加服务端校时、换连接后重新建立计时基准。仅生成报告、没有命中目标消息或未在预算内恢复都不能通过。

### 5.5 房间和连接生命周期

- **REQ-F030**：验证晚加入成员获得当前共享视频和经发送时刻补龄后的播放快照。
- **REQ-F031**：验证成员加入、离开、断线重连和显式离房；自动重连必须复用会话成员身份，显式离房不得复用。
- **REQ-F032** 通过真实入口绑定同一共享视频后，分别终止已入房的扩展 worker 两次。每次确认旧执行上下文已失效，记录实际唤醒事件，排除 alarm、自发重试及测试代码提前唤醒。第一次先关闭旧 popup 及端口，再打开新 action popup。连接请求先于状态查询，端口首帧和查询答复均须等待初始化结束，设置恢复与房间重新连通分开判定。第二次重载受控页面，记录页内按钮设置请求、公告查询及房间 hydration 的实际顺序。两次均须验证房间恢复，另以新的跨端播放操作证明消息处理已恢复。
- **REQ-F033** 五项恢复各自验证下表的触发条件和唯一成功结果。断线期间允许暂时性错误，重连完成后错误必须消失。所有路径最后都要发起一次新的跨端播放操作，并在另一端验证结果。

  | 操作键                            | 故障或动作                                                                              | 必须观察到的结果                                                                                              |
  | --------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
  | `recovery.browser-offline-online` | 使单端离线，确认原连接已断且至少一次自动重试未成功，再恢复在线                          | 原成员自动回房，无重复成员，无需手动加入                                                                      |
  | `recovery.rejoin-full`            | 成员断开后由其他客户端占满房间，自动重入收到 `room_full` 时并发加载四个标签页并本地跳转 | 退避期间隐藏旧成员、禁止越权请求。腾位后以原身份恢复到房主最新暂停位置，并验证双向操作                        |
  | `recovery.server-restart`         | 优雅关闭服务进程并在同一地址启动新进程，复用本轮 Redis 房间和运行时存储                 | 收到 `1001 / server_shutting_down` 后显示维护提示，新进程中以原成员身份重连并取得新鲜房间态                   |
  | `recovery.tab-reload`             | 刷新共享标签页并确认 content 文档已更换                                                 | 新文档重新绑定相同的规范化 URL，取得当前房间态                                                                |
  | `recovery.shared-tab-close`       | 保留一个普通标签页，关闭唯一的共享标签页                                                | 诊断日志证实绑定清除，房间、身份和共享视频保留。稳定窗口内不自动建页，点击 popup 共享卡片后才重开或认领标签页 |

  内存服务重启丢失房间的负向对照必须收到 `room_not_found`、清空本地房间并显示错误。该结果不能代替 Redis 恢复成功。

- **REQ-F034** 两成员近同时操作时，最终状态遵循服务端权威规则，旧 actor 的迟到快照不能覆盖新快照。扣住一端的普通进度，让另一端真实后拖，再按进度、跳转的顺序连续放行。确认首个显式跳转获广播，双方和房间均跟进。另在旧房间的下行播放帧仍积压时切换到新的空房间，核验旧成员、共享视频和进度均未带入新房间。
- **REQ-F035**：验证分享所有者离开、断线重连和新成员加入时，客户端最终看到的分享所有者与服务端完整房间态一致；首次归属重同步 `room_state_updated` 被事件总线拒收时，必须在没有后续房间操作或页面刷新的情况下依靠重试最终收敛。
- **REQ-F036**：浏览器完全退出后的行为必须符合当前 `chrome.storage.session` 语义：重启同一隔离 profile 后，popup 不得声称恢复已关闭的房间会话；服务端会话清理和稳定窗口内不重新出现该会话也必须同时成立。
- **REQ-F037**：验证 runtime index reaper 清理离线节点会话后，存活客户端最终移除幽灵成员并获得正确的分享所有者；首次清理通告 `room_state_updated` 被事件总线拒收、房间随后保持空闲且后续 sweep 已无法从 runtime index 重新发现该房间时，必须仅依靠保留记录的重试最终收敛。临时停用该重试轨迹时，此场景必须因客户端成员或所有者持续陈旧而失败。

### 5.6 管理后台

- **REQ-F040**：验证管理员登录、登录失败、会话过期和退出。另须覆盖已有有效 token 的身份初始化恢复：先让首次 `/api/admin/me` 因网络或 5xx 失败并显示“管理员身份校验失败”，再点击该错误页自己的“重试”按钮；必须观察同一 bearer token 发起新的 `/api/admin/me` 往返并恢复管理员身份及受保护页面，业务页面的 error-retry 或重新登录不能替代 `admin.auth.restore-retry`。
- **REQ-F041**：从真实侧栏分别点击进入 overview、rooms、events、audit、config 和 announcement；六个导航动作各自核验目标 path、页头标题、侧栏选中项和目标页面可见内容，直接打开目标路由不能代替导航证据。验证各页面加载、刷新及错误重试；逐项验证实际存在的自动刷新、筛选字段、排序字段与升降方向、分页/页大小、房间选择/清空选择、详情抽屉和 JSON 详情入口，不得只使用一个筛选字段或一个排序方向就宣称整页已覆盖。房间列表须按创建时间、最后活跃时间、人数分别升序和降序排列，逐项核验请求、排序指示和可区分的行序。页面加载、手动刷新、错误重试或自动刷新开关控制多条查询时都必须逐条核验；关闭自动刷新后必须跨过至少一个完整配置刷新周期及调度容差，证明没有继续发出 overview/readyz、房间列表/已打开详情或对应页面列表查询。
- **REQ-F042**：验证关闭房间、提前过期、清空共享视频、踢出成员和断开会话的确认、原因、成功结果及取消；批量关闭与批量过期必须分别覆盖确认、原因、成功、部分失败及取消，批量结果框还须覆盖关闭。每个取消操作都必须从真实按钮关闭确认框，证明取消后旧 pending action 已清除；重新选择同一动作打开确认框时，只能绑定这次新建的当前 action，且提交状态、错误和原因输入已重置，并在稳定窗口内证明没有治理请求、房间或客户端状态变化。批量结果框关闭也必须跨同一稳定窗口证明没有重复治理请求。另一治理动作或单/批量兄弟路径的取消证据不能替代。
- **REQ-F043**：治理动作必须由真实扩展客户端观察结果，例如被踢客户端断开并显示错误；按当前实现，被“断开会话”的客户端必须清空当前房间上下文、停止自动重连并显示专用错误。只断言管理 API 返回成功不算完整 E2E。
- **REQ-F044**：viewer、operator、admin 的操作可见性都必须覆盖；viewer 直接调用写接口的服务端授权拒绝必须覆盖，operator 与 admin 当前均有治理写权限，不要求构造不存在的角色拒绝。
- **REQ-F045** 管理员发布、替换和撤回公告。分别验证确认、取消和服务端结果，撤回单独校验原因。取消后无写请求、无公告变化。提交空内容、缺失到期时间、已过期或超出 30 天的输入均应被拦截。通知和警告、带或不带计划时间分别验证请求和回显，计划时间只供展示。用固定轮询验证另一管理员的更改，不能用手动刷新代替。
  - 已入房扩展在 popup 和工具栏徽标接收公告，只有警告还在页面置顶。新入房成员也应收到当前公告。替换须显示新 ID 对应的内容，撤回和过期后各入口清空。
  - 分别从 popup 和页内关闭公告，验证同一客户端其他入口同步隐藏、重新入房后同一 ID 不再出现、另一客户端不受影响、新 ID 仍可见。

### 5.7 跨浏览器与真实站点

- **REQ-F050**：Chrome/Edge 实机 smoke 至少覆盖构建产物加载、popup、双客户端建房/入房、分享及播放/暂停/seek/永久倍速。
- **REQ-F051**：Firefox smoke 必须加载 Firefox 专用构建，在不访问线上 Bilibili 的确定性页面夹具上验证 event page、随机 `moz-extension://<uuid>` Origin、`ws://localhost` 和包括播放/暂停/seek/永久倍速在内的核心同步流程。
- **REQ-F052**：真实站点 canary 至少访问普通视频、番剧和 festival 公开页面；需要登录的稍后再看场景仅在专用测试账号凭据可用时运行。
- **REQ-F053**：真实站点测试不得高频刷新、批量抓取或尝试绕过验证码；遭遇登录/风控/地区限制时应报告为外部阻塞，而非伪装为产品通过。
- **REQ-F054**：WSL 服务端 + Windows 浏览器场景必须保留，并在不修改宿主机或 WSL 系统时钟的前提下，先让一个隔离的新服务端、房间和浏览器 profile 在固定正偏移下完成校时，再让偏移线性下降至少两个 `sync:ping` 周期；漂移总量必须大于播放容差，且以毫秒计的漂移时长必须大于漂移总量，使注入后的服务端逻辑时间和播放版本始终单调不减。漂移期间必须从原始 ping 分量和 popup 诊断值证明当前钟差与已发布估计之间形成了足以越过播放容差的滞后，并在该滞后窗口连续产生播放快照。正确实现必须继续收敛；临时恢复“服务端时间戳减本地时间戳”的错误实现后，同一场景必须因位置被滞后估计持续过度外推而失败。

## 6. 测试判定要求

- **REQ-O001**：核心断言优先使用用户可见 UI、浏览器可观察的 `HTMLVideoElement` 状态和公开管理 API；不得只读取 extension 内部 store 后宣布用户流程成功。
- **REQ-O002**：位置同步容差、等待上限和消息风暴上限必须在单一策略模块中定义，不得散落于用例。第一阶段技术 spike 必须以当前 reconcile 阈值和实机基线校准具体数值。
- **REQ-O003**：每个 `peer-sync` 操作至少验证发起端反馈、真实接收端结果和稳定窗口内没有反向污染三项中的两项，且真实接收端结果不可省略；`peer-sync-strict` 必须三项全部验证。服务端房间态、API 成功或审计记录属于独立的 `server-result`，不得冒充接收端结果。
- **REQ-O004**：失败后的自动重跑只可用于分类“可复现/偶发”，第一次失败仍必须保留并计入稳定性指标；不得以重跑变绿替换原失败结论。
- **REQ-O005**：回归用例在修复提交进入主干前必须证明其能在缺少修复时失败。实现时应使用安全的文件备份或独立 worktree 验证，不得破坏未提交修改。
- **REQ-O006**：涉及跨时钟的断言只能比较同一时钟上的差值或协议携带的时长；不得在测试 oracle 中重新引入服务端时间戳减本地时间戳。跨时钟回归场景必须先证明固定偏移下的校时估计已稳定，再以不会令服务端逻辑时间或播放版本倒退的连续漂移制造当前钟差与已发布估计之间的可测滞后；滞后幅度须足以越过统一播放容差，并以错误算法负向对照证明测试具有判别力。固定偏移会同时进入 `clockOffsetMs` 和 `playback.serverTime` 而相互抵消，不能单独充当该负向对照。

## 7. 非功能需求

### 7.1 稳定性和耗时

- **REQ-N001**：PR 硬门禁的目标总耗时为 10 分钟以内；P0 smoke 应在 5 分钟以内给出结果。首次启用时的耗时例外仅适用于本次切换，详见[E2E-506 一次性验收记录](../reference/browser-e2e-gate.zh-CN.md)。
- **REQ-N002**：确定性测试不得依赖线上 Bilibili、公共 WebSocket 服务、个人账号或浏览器商店。
- **REQ-N003**：用例不得使用固定 `sleep` 作为成功条件；等待必须绑定可观察事件、状态或带诊断信息的超时。
- **REQ-N004**：媒体夹具必须短小、来源明确、可在仓库许可证下使用，且能稳定产生 play/pause/seek/rate/buffering/ended 信号。

### 7.2 可诊断性

- **REQ-N010**：失败 artifact 必须包含 run ID、场景 ID、attempt ID、commit SHA、浏览器及版本、操作系统、扩展 ID/Origin、服务端端口、随机种子和各步骤起止时间；若失败前已经开始用户操作，还必须包含该操作的 operation execution ID，启动/清理等场景级失败则明确标记为尚无操作执行组。
- **REQ-N011**：保存每个浏览器上下文的遮罩截图、控制台/页面错误、service worker 或 event page 日志，以及服务端结构化日志；无凭据的 Playwright 上下文还须保存 trace，Firefox WebDriver lane 须保存 geckodriver/Marionette 日志和经过清洗的 WebDriver 命令/事件记录，并在 BiDi 能力可用且能证明已去除敏感头、cookie 和正文时保存网络事件或 HAR。场景只要会创建、复制、展示或输入邀请串、token、密码或 cookie，就必须在上下文启动前关闭原始 trace/HAR/网络正文，改用步骤日志、播放器采样、遮罩截图和服务端事件等价诊断，并在元数据中说明能力差异；不得依赖上传前丢弃已经捕获凭据的 trace，也不得伪造 `trace.zip`。
- **REQ-N012**：播放同步失败必须附带双方在同一采样周期的 URL、`currentTime`、`paused`、`readyState`、`playbackRate` 和本地单调采样值。
- **REQ-N013**：清理失败、浏览器崩溃和 artifact 上传失败本身都必须使对应 job 明确失败。
- **REQ-N014**：所有待上传文件都必须经过 allowlist 和 archive-aware 敏感信息扫描；扫描器至少使用本次运行登记的 token、cookie、密码、邀请串及通用 `Authorization`/`Cookie` 模式检查文本、解包后的 trace/HAR/归档内容和元数据。截图必须在采集时遮罩敏感区域。无法可靠清洗或扫描的非结构化产物不得上传，并须以无敏感数据的失败摘要替代；扫描失败本身使 job 失败。

### 7.3 安全与隐私

- **REQ-N020**：公开仓库的外部 PR 不得直接在持久化 Windows 自托管 runner 上执行任意提交代码。
- **REQ-N021**：实机 job 只能运行可信分支、维护者批准的 SHA，或运行在任务后销毁的隔离 VM 中。
- **REQ-N022**：测试账号必须是专用低权限账号；cookie/token 由 Actions secret 或系统凭据库注入，不进入仓库、artifact 或日志。
- **REQ-N023**：测试不得复用维护者日常浏览器 profile、个人 Bilibili 账号或生产服务端凭据。
- **REQ-N024**：临时目录清理只能作用于本次运行创建并校验过的明确路径，禁止对用户目录或工作区根执行递归删除。

## 8. 触发与门禁策略

| 触发            | 环境                  | 套件                                               | 门禁                               |
| --------------- | --------------------- | -------------------------------------------------- | ---------------------------------- |
| Pull request    | GitHub 托管 Ubuntu    | 现有检查 + 确定性 Chromium 双客户端 + admin-ui E2E | 硬门禁                             |
| `main` push     | GitHub 托管 Ubuntu    | 与 PR 相同                                         | 硬门禁                             |
| 每日定时        | 受保护 Windows runner | Chrome、Edge、Firefox 核心实机 smoke               | 硬门禁并告警；不追溯阻断已合并提交 |
| 每日定时        | 受保护 Windows runner | 真实 Bilibili canary                               | 软门禁；连续失败升级为人工检查     |
| 发布候选/tag 前 | 受保护 runner         | 发布产物、全浏览器核心矩阵、真实站点 canary        | 发布门禁；外部站点阻塞须人工确认   |

完整门禁启用后，文档、翻译或纯元数据改动可以通过路径分类跳过浏览器 E2E，但本文件是第 5.1 节权威操作/策略映射的载体，修改 `docs/design/automated-real-browser-testing-requirements.zh-CN.md` 时不得走纯文档跳过路径，必须运行完整 browser E2E 及规格—catalog 漂移检查。修改分类规则本身也必须受测试保护；`extension/`、`server/`、`packages/protocol/`、`packages/admin-ui/`、测试夹具、构建脚本和相关 workflow 的改动不得跳过。

## 9. 需求追踪

实施阶段必须维护机器可读或 Markdown 形式的追踪表，至少包含：

```text
需求 ID → 操作键 → 断言策略 → 必要断言键/类别 → 场景 ID/尝试 ID/操作执行 ID → 自动化层 → 浏览器/页面矩阵 → 最近结果 → 负责人
```

一个需求可以由多个场景覆盖；一个场景也可以覆盖多个需求，但不得用“被其他测试间接覆盖”而没有明确断言的方式关闭需求。

追踪不能只读取场景的静态 tag。共享断言 helper 必须在每个 catalog 操作实例开始时创建本次尝试内唯一的 `operationExecutionId`；这里的操作实例既包括真实用户动作，也包括自动加载/刷新、生命周期事件和 runner 驱动的后台终止、浏览器退出、reaper 等非手势操作。该次操作的每条证据都输出 `runId`、`scenarioId`、`attemptId`、`operationExecutionId`、本次尝试内唯一的 `evidenceId`、`requirementId`、完全展开的 `operationKey`、`assertionKey`、断言类别（发起端用户可见、真实接收端结果、服务端结果、稳定窗口）、结果和时间。覆盖检查以 `(runId, scenarioId, attemptId, operationExecutionId, operationKey)` 为不可拆分执行组，对每组实际通过且类别与 catalog 固定映射一致的证据，分别计算机器可读必要断言键和必要类别集合差；一个操作只有至少一个执行组同时满足该操作的全部必要断言键和类别才算覆盖，不得跨执行组、场景或重试拼接。catalog 中重复声明操作键或断言键必须失败；P0 smoke、分域场景或诊断重试可以各自完整核验同一操作，报告须保留全部执行组，不能把后一个场景或尝试误判为重复。测试运行器的首次失败、skip 或未执行断言仍独立使完整 job 失败，不能被后续完整执行组掩盖。空测试、跳过断言、未知键、通配键、把同一 `operationExecutionId` 分配给两个不同的 catalog 操作实例、同一次尝试内重复 `evidenceId`、策略或类别错配、把一次操作的断言拆到不同执行组、用 `server-result` 冒充 `peer-result`，以及只声明 requirement ID 均不得计为覆盖。
