# 浏览器周报与发布前检查

## 托管 Chromium（E2E-704，REQ-N001）

[每周工作流](../../.github/workflows/browser-week.yml)在 UTC 周一 03:17 或主分支手动触发。只读 Actions 元数据，统计前七个完整 UTC 日内创建的 PR 和主分支运行。只取第一次尝试。无需重跑测试、下载 PR 附件或使用 Windows 机器。

从已登录 gh 且有公开仓库 Actions 读取权限的本地副本根目录复算，使用 Node 22.22 以上版本。

```bash
mkdir -p .tmp
node --experimental-strip-types packages/e2e/src/browser-week.ts
```

- `browser-week.json` 保存每次运行的编号、作业秒数、首轮报告压缩字节数和类别，以及 P95、最大耗时、可用样本数。首轮场景工件保留 8 天以覆盖周报窗口。Actions 将周报保留 90 天，本地默认写入 `.tmp/`。零样本不能证明达标。
- 完整作业从 GitHub 作业开始到结束计算，超过 600 秒告警。冒烟从安装前的计时步骤到两项冒烟及证据核验完成，超过 300 秒记录警告并进入周报。接入前的历史作业没有独立的冒烟超时标记。时间目标不因告警或历史例外改变。
- 首轮没有作业时，按该次尝试的结论单列等待审批和取消。已有重跑时读取 `attempts/1`，不能用最新结论替代首轮。审批到期有时只返回 `failure`。仅在 PR 首轮没有作业且 [GitHub 注释明确确认到期](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51617446823/attempts/1) 时，在分类表登记 `approval-expired`，计入审批。其余缺少首轮作业或有效起止时间的记录计入 `runnerUnavailable`，仅表示调度数据缺失，无法据此判断运行器故障。
- 文档跳过、进入矩阵前的取消和已核实的负向对照单列。安装、上传等失败计入基础设施。矩阵执行失败或中途取消先标记待分诊，禁止根据一次通过的重跑推断原因。分诊只更新类别，已修复的历史失败仍会触发当周告警。
- 维护者按[分诊手册](browser-fixtures.zh-CN.md)在一个工作日内核对首轮证据。以运行 ID 为键在 [分类表](../../packages/e2e/src/browser-triage.json) 提交经核实的 `product`、`harness`、`harness-flake` 或 `external`。只有已核实的故意失败才用 `control`，例如 [#349 缺证据演练](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51540542268)。禁止填入通过。
- 失败或超预算时先上传带编号的 `browser-tasks.md`，再使周报作业失败告警。每项以 `E2E-704-<运行 ID>` 链接首轮，修复 PR 引用该编号。记录不覆盖原运行，不修改 PR 合并状态。PR 检查与真实站点结果分开。

## 私有控制端（E2E-608，REQ-G05、REQ-G07）

**部署状态**　当前只交付调度入口和判定逻辑。未连接专机、账号、通知渠道或实际打标签权限。公开仓库无自托管工作流。完成 [E2E-601 隔离验收](windows-browser-runner.zh-CN.md)之后，才由受保护的私有控制端驱动一次性 VM。禁止在个人电脑或公共 PR 上执行批处理。

将已审核版本的脚本和策略放在控制端只读目录 `/opt/bili-browser`，保持仓库相对路径。Linux 控制端需 Bash、Git、Node 22.22+、flock 和 timeout。控制用户独占 `/var/lib/bili-browser`（0700），与检出目录分离。控制端的 `login-mode` 文件必须明确写入 `unconfigured` 或 `configured`。当前保持前者，不提供登录凭据。启用 E2E-607 后，在专用登录环境完成两种稍后再看页面和昵称检查，将结果单独交给控制端。启用后缺结果或失败会阻断发布。

1. 按[每日计划模板](browser-controller.cron)在 UTC 02:17 运行。控制端从固定项目解析受保护 main 最新 SHA，创建随机 UUID，独占锁并登记 pending。每次只派一个任务。
2. 独立部署的 `bin/dispatch` 接收模式、完整 SHA、UUID、登录策略和候选摘要。调度端必须验证来源、SHA 和运行资格，执行任务外预检，通过后才允许检出和安装。Windows 在无凭据的专用本地用户进程中使用固定目录 `C:\BiliSyncPlayE2E\revision`。禁止直接从 Actions 任务进程运行浏览器。
3. 在专机内执行下列命令。Firefox 权限仅适用于该独立 VM。批次按顺序执行 Chrome、Edge、Firefox 双端，Chrome 和 Edge 跨时钟，最后低频执行三个公开页面。出现登录或风控停止。调度端读取 `.tmp/batch-<UUID>/receipt.json` 并核对各场景已扫描的压缩包和退出状态。只保留脱敏结果。缺失或不一致的证据不得用于放行。
4. 调度端在任何结果下执行任务后预检、注销 Runner 并销毁 VM 和磁盘。由控制端独立生成 `<UUID>/envelope.json`。仅在确认没有残留资源后返回 0，包含测试失败的情况。调度超时 45 分钟，必须另有独立销毁保障。失联、回执不完整或隔离失败保留 pending 并阻止新任务。维护者核实销毁记录后才可归档该标记。
5. `bin/alert` 接收告警类别和可选 UUID，按 `verdict.json` 中的固定标签区分离线、基础设施、产品失败和外部阻塞。连续两次外部阻塞或超过 24 小时未获得有效结果在下次评估时升级。首次外部阻塞为 advisory，不能算作站点通过。控制端按批次追加 `history.ndjson` 并汇总最近七天的可用性、产品失败、外部阻塞及基础设施失败。独立监控控制端自身心跳。

```powershell
npm.cmd ci
npm.cmd run build -w @bili-syncplay/protocol
npm.cmd run build -w @bili-syncplay/server
node.exe --import tsx packages/e2e/src/windows-batch.ts $sha $id --allow-system-access
```

## 候选发布

在私有控制端的状态目录运行，第二个参数来自受保护 main，第三个参数是候选产物清单的 SHA-256。将下述命令作为受保护打标签流水线的前置步骤。只允许同一次运行退出 0 且判定为 passed 的相同提交和产物。不得把日巡检结果用于发布。

```bash
bash /opt/bili-browser/scripts/browser-controller.sh release "$sha" "$manifest_digest"
```

控制端接口见 [Receipt 与 Batch](../../packages/e2e/src/browser-control.ts)。未派出任务且确认没有 VM 时写入 JSON `null`。其他情况由控制端将原始批次放入 `batch`，独立确认 `preflight`、`cleanup`、`destroyed`。发布时必须独立验证候选包及清单，填写实际 `verifiedDigest`，禁止回填请求值。源码构建的实机结果无法代替发布产物验证。登录启用时单列 `login`。生产打标签流程仍待专机验收和私有端接线。外部阻塞使发布检查非零，须人工单独处置。

## 离线演练

仓库根目录安装依赖并构建协议后，在 Linux 执行 `node --import tsx --test packages/e2e/test/browser-operations.test.ts packages/e2e/test/browser-controller.test.ts`。使用内存场景和本地模拟调度器，不启动真实浏览器、不创建标签、不发送通知。演练覆盖错误 SHA、错误产物摘要、离线、过期、缺失场景、登录策略、连续阻塞、丢失清理回执及后续任务拒绝。
