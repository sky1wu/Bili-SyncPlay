# Windows 浏览器测试机预检（E2E-601）

当前只提供离线预检。专机、调度隔离和任务后清理尚未验收。公开仓库保持零台自托管 Runner，现有 Chromium 合并检查照常运行。

## 先隔离调度

当前仓库归个人所有。[Runner 组](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access)的组织策略不能直接用于此仓库。按 [GitHub 自托管安全指南](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners)，不要把自托管机器注册到这个公开仓库。标签、作业内的 `if`、环境审批和本地预检都无法阻止另一个工作流请求同一台机器。

建议另行批准一个只有维护者可写、禁用 fork 的私有调度仓库。接入前必须完成以下配置。

1. 只让该私有仓库访问 Runner。保护默认分支、工作流和控制脚本，限制所有分支和标签的写入权限。仅允许受信的默认分支定时或维护者手动触发。禁止 PR、评论和外部事件转发。若无法在调度前落实隔离，保持离线。
2. 控制端从固定的 `sky1wu/Bili-SyncPlay` 独立解析受保护的 `main` 或已审核发布引用，手动运行也须核对维护者批准的完整提交 SHA。拒绝其他仓库、PR 引用、任意下载地址和未批准提交。固定工作流依赖的完整 SHA，检出后比对 HEAD，核验通过前不得执行构建、安装依赖或恢复缓存。
3. 仅在隔离的 Windows x64 虚拟机中运行，单机单任务，最大并发 1。预留标签 `self-hosted, windows, x64, bili-syncplay-e2e`。每次用干净镜像新建 VM，Runner 只接一项任务。控制端在成功、失败、超时或取消后都要注销 Runner 并销毁 VM 和临时盘。丢失清理回执立即停止派单。

## 准备干净镜像

- 专用本地标准用户 `BiliSyncPlayE2E` 只加入 Users，禁用提权。核实组成员、用户权利和网络策略，禁止访问生产网络、云元数据、个人目录、共享盘、SSH 代理和日常 WSL 发行版。为后续跨时钟场景单独准备 WSL 环境。
- 系统盘为 C，使用原生 x64 Node.js 22.22 或支持直接执行 TypeScript 和 `import.meta.main` 的更新 LTS。Windows PowerShell 5.1 及系统模块须可用。管理员将审核过的预检文件按仓库相对路径置于本地只读工具目录，确保工具、模块搜索路径和启动环境受信。遵循机器执行策略，必要时由管理员按既有流程签名。
- 在 C 盘根目录预建空目录 `C:\BiliSyncPlayE2E`，仅供本次任务的工作副本、临时文件和独立浏览器 profile。禁用 ACL 继承，所有者为 SYSTEM 或 Administrators。只给 SYSTEM、Administrators 完全控制，给专用用户修改权限，应用于此文件夹、子文件夹及文件。禁止重解析点。工具、Runner 安装和控制日志放在该目录外。
- 从发行商安装稳定版并核对签名和版本。预检只检查下列文件是否存在。关闭浏览器后台常驻和 Edge 启动增强，确保无浏览器或驱动进程。
  - `C:\Program Files\Google\Chrome\Application\chrome.exe`
  - `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`
  - `C:\Program Files\Mozilla Firefox\firefox.exe`
- 镜像不携带登录态、生产凭据、个人账号或注册令牌。控制端保管注册权限，任务只获最低只读权限，检出禁用持久凭据。当前不注入 B 站凭据。后续 E2E-607 单独审批专用低权限账号，由凭据库临时注入。禁传原始环境、profile、令牌和带认证信息的日志。

## 在任务外执行

在安装 Runner 前、任务进程和 Runner 退出后，由控制端以专用用户从受信工具根目录执行同一命令。无需 `npm ci`。不要从待测工作树调用，也不要在 Actions 步骤内执行。

```powershell
node.exe packages/e2e/src/windows-preflight.ts
```

只接受退出码 0 和 `Windows host preflight passed (local checks only)` 同时出现。失败时保留检查项名称，隔离该实例。不要手工清空目录、杀死无关进程或删除报错变量来取得通过。

| 失败项                                    | 排查方向                                                                |
| ----------------------------------------- | ----------------------------------------------------------------------- |
| `windowsX64`、`hostProbe`                 | 核对架构、脚本位置、签名策略、系统模块和探针超时                        |
| `cleanEnvironment`                        | 排查 Actions、SSH、B 站和常见凭据变量名。探针不读取变量值               |
| `dedicatedLocalUser`、`nonAdmin`          | 核对本机账号和 SID、Users 组及额外本地组、域组和 UAC 过滤后的管理员身份 |
| `isolatedDirectory`、`emptyDirectory`     | 核对工作目录、ACL、重解析点及隐藏文件                                   |
| `browsersInstalled`、`noBrowserProcesses` | 核对固定安装位置及浏览器、WebDriver 残留                                |

预检只观察当前进程环境的变量名、指定目录和进程快照，不能证明整机无凭据、工作流可信或机器已销毁。默认回归由 `npm test` 执行。Windows ACL 回归另在本地受信副本运行，使用内存权限描述符，不改系统权限。

```powershell
powershell.exe -NoProfile -NonInteractive -File packages/e2e/test/windows-host.test.ps1
```

## 专机接入验收（待办）

- [ ] 记录调度仓库权限、工作流版本、隔离网络和镜像版本。用外部 fork 测试 PR 验证无法派单，记录调度端拒绝证据。验证未批准 SHA 被拒，可信 SHA 能在单实例运行，第二份任务排队。
- [ ] 分别演练成功、失败、取消、超时和浏览器崩溃。编排器只能清理本轮创建且校验过的路径，保留预置的无关哨兵。模拟残留 profile、浏览器和假凭据变量，确认预检拒绝。
- [ ] 每轮核对前后预检、临时凭据失效、无浏览器和 profile 残留、脱敏产物、Runner 注销及 VM 和磁盘销毁记录。机器失联时由外部控制端兜底销毁，缺证据记失败。全部完成后再关闭 E2E-601。
