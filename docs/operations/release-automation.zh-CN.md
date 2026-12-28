# 商店自动送审与低峰部署

[English](./release-automation.md) | [简体中文](./release-automation.zh-CN.md)

[正式发版](../development.zh-CN.md#自动化-github-release)后，扩展和服务端分开交付。三家商店并行送审，服务端等到低峰才重启。商店审核时间由各平台决定。新扩展与旧服务器同用时，手动分享只能确认已发送。

两个工作流都只处理本仓库最新的非草稿、非预发布版本。标签必须是 `vX.Y.Z`，指向 `main` 历史中的提交。自动送审还会核对发布工作流的提交。所有操作脚本取自默认分支，凭据只配置在限制为 `main` 的 GitHub **Environment** 中。不要把凭据、主机地址或线上流量贴到 PR、日志和仓库文件里。

## 配置商店

在 **Settings → Environments** 中打开下表对应的环境。为每家商店单独添加一个名为 `STORE_AUTH` 的 **Environment secret**。值为一行 JSON，用真实值替换示例。不要在仓库级别设置同名密钥。

| 环境            | JSON 结构                                                                  | 准备工作                                                                                                                                                                                                        |
| --------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store-chrome`  | `{"publisherId":"…","clientId":"…","clientSecret":"…","refreshToken":"…"}` | 按 [Chrome Web Store API v2](https://developer.chrome.com/docs/webstore/using-api/) 启用 API 并完成 OAuth 授权，范围为 `https://www.googleapis.com/auth/chromewebstore`。使用发布者 ID，扩展 ID 由代码核对。    |
| `store-edge`    | `{"productId":"…","clientId":"…","apiKey":"…"}`                            | 在 [Partner Center](https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/using-addons-api) 中启用 v1.1，填写产品 GUID、API 客户端 ID 和 API 密钥。商店页面地址中的扩展 ID 不能代替产品 GUID。 |
| `store-firefox` | `{"issuer":"…","secret":"…"}`                                              | 使用 [AMO API 凭据](https://addons.mozilla.org/developers/addon/api/key/)。扩展 GUID 必须和现有条目一致，首次上架先在开发者中心完成元数据和授权。                                                               |

以上流程更新已有条目。自动发布时未配置的商店单独跳过，配置不完整会报错。三家互不等待。每个商店每次只运行一个任务，提交期间请勿同时手动更改商店草稿。

### 排查授权失败

在 **Actions → Submit browser stores → Run workflow** 选择 `main`、最新正式标签、对应商店及 `check`。该任务只有仓库内容读取权限，读取所选商店的环境密钥，不上传扩展、不创建送审回执。它会检查字段格式、空白、额外引号和常见错位。Chrome 会用独立的 `curl` 请求换取令牌并读取扩展状态，便于与正式送审的 Python 请求交叉验证。字段仅通过标准输入传给 `curl`，命令行与日志中不包含凭据。Edge 和 Firefox 只查格式，不能据此确认平台已授权。检查实际发布包继续使用不接触凭据的 `verify`。

- Chrome 上传后，`check` 还会核对此版本是否已上架或已送审。API 可能省略草稿详情。若送审失败，检查开发者后台要求完成的账号操作，以及首页和隐私政策能否公开访问。重试前先核对当前草稿和审核状态。
- Chrome 在换取令牌时出现 `refresh grant rejected`，检查刷新令牌是否过期、被撤销或由其他 OAuth 客户端签发。用同一客户端重新授权并更新 `refreshToken`。`OAuth client rejected` 时核对 `clientId` 和 `clientSecret` 的配对。
- Edge 在上传时出现 `client ID rejected` 或 `API key rejected`，核对 Partner Center 的 API 客户端 ID 和同一账户生成的有效密钥。`apiKey` 只填密钥值，工作流会添加 `ApiKey` 前缀。产品相关错误请核对该账户中的产品 GUID。
- 工作流仅显示预定义的错误类别。单独一个 HTTP 状态码无法确定失效的字段。请在商店后台核实请求状态后，按下文步骤仅重试受影响的商店。

### 触发、演练和补交

- [Submit browser stores](../../.github/workflows/stores.yml) 监听由标签推送触发的 `Release Extension` 成功事件。通过 [workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_run) 启动，避免依赖机器人创建 Release 时再次触发发布事件。
- 在 **Actions → Submit browser stores → Run workflow** 选择 `main`，填写最新正式标签，选择 `all` 或单个商店。默认 `verify` 不读取商店凭据，也不调用商店写接口。它下载 GitHub Release 附件，核对 SHA-256、版本与扩展身份，准备上架包和审核源码。补填密钥不会自动补发历史版本。
- 选择 `submit` 发送经过验证的版本。Chrome 使用发布页的 ZIP，上传完成后提交审核。Edge 从同一包只移除 Chrome 的清单 `key` 字段，分别等待上传及提交操作成功。Firefox 向 [AMO](https://mozilla.github.io/addons-server/topics/api/addons.html) 提交 `listed` 更新，同时提供由同一提交导出的源码 ZIP 和 `BUILD-FIREFOX.md`。[源码复现要求](https://extensionworkshop.com/documentation/publish/source-code-submission/)。
- 写入前在 GitHub Deployments 的 `store-receipts` 环境按提交和商店记录一次尝试。`success` 表示平台已接收提交或已有该版本，重复运行跳过。审批通过及实际上架需查商店后台。请求超时、任务中断或记录失败时，先核对商店后台。如果确实还需要重新提交，使用 `retry` 并只选一家。成功记录不能通过 `retry` 覆盖。
- 三个商店使用分开的环境，手动演练使用不含商店密钥的 `store-verification`。工作流不打印商店响应正文。凭据更新时仅替换对应环境的 `STORE_AUTH`。

## 接入单节点 systemd 服务

[Off-peak systemd deployment](../../.github/workflows/off-peak.yml) 适用于 Ubuntu 上已经由非 root 用户运行的单个房间节点。需要 Python 3.10+、Node.js 22.22+、npm、Git、OpenSSH、sudo 和 systemd。服务和 `/metrics` 要能在本机回环地址访问。主机应能访问 GitHub 和 npm 公共仓库。需保留房间时先配置 Redis。

1. 在可信设备生成一对专用 Ed25519 部署密钥。只把公钥交给服务器。通过可信通道核对服务器 Ed25519 主机公钥。不要复用个人密钥或使用运行时扫描结果代替已核对的主机密钥。
2. 在主机上准备私有策略文件。以下为示例，时间按指定时区。动态策略使用 `low_percentile`（1 至 25），旧配置可保留固定上限 `max_connections`，两者必须且只能选一个。`metrics_port` 省略时使用 `port`。没有低峰窗口时不要启用。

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

3. 从已审查的提交将 `scripts/delivery` 交给主机管理员。在该目录运行 `sudo bash install.sh /path/to/policy.json /path/to/trigger.pub`。安装前读取现有服务和指标，安装时创建独立触发用户 `bsp-trigger`、无登录权限的构建用户 `bsp-build` 及受限命令。此时不重启服务。配置位于 `/etc/bsp-delivery.json`，主机端代码位于 `/usr/local/libexec/bsp-delivery`，代码更新需重新执行安装。
4. 在仅允许 `main` 的 `server-production` 环境设置 `BSP_SSH_HOST`、`BSP_SSH_PRIVATE_KEY`、`BSP_SSH_HOST_KEY`（`ssh-ed25519` 和公钥主体）。非默认端口另设 `BSP_SSH_PORT`。GitHub 无需服务器管理员密钥、Redis 密码或指标令牌。
5. 依次手动运行 `probe`、`stage`，确认主机和预构建正常。最后在仓库 **Actions variables** 中设置 `BSP_AUTO_DEPLOY=true`。删除或关闭此变量会暂停后续定时任务，已启动的切换仍需在主机上确认。

### 运行与恢复

- 默认在北京时间 08 时和 09 时的第 03、18、33、48 分钟由 Actions 请求部署。定时运行可能延迟或缺失。主机按实际时钟执行策略，窗口支持跨午夜，最后 7 分钟不开始新切换。调整窗口时同步调整工作流的时区和调度时间。
- 启用 `low_percentile` 后，安装器会开启 `bsp-traffic.timer`。它每 5 分钟通过本机回环地址采样一次，只将时段编号和连接总数写入仅 root 可读的 `/opt/bsp-releases/<unit>.traffic.json`，不发起部署。切回固定上限并重新安装会停用采样。
- 取过去 12 小时已经结束的 144 个时段，至少需 130 个有效样本，且最近一个完整时段必须有样本。首次安装需约 11 小时积累数据。样本不足时顺延，可用 `systemctl status bsp-traffic.timer` 和 `journalctl -u bsp-traffic.service` 检查采样。
- 按示例配置，将连接数升序排列，分别取第 5 和第 90 百分位（排名向上取整）。上限取第 5 百分位和第 90 百分位一半中的较小值，向下取整。这样既能适应流量增长，也能避开持续繁忙的时段。预构建后和切换前都重新核对，同一次部署期间上限只能收紧。
- `probe` 只读检查正式版本、现有进程、健康状态和实时指标。`stage` 在 `/opt/bsp-releases` 旁路构建并校验新版本。构建用户无法使用触发密钥。相同或更旧版本不会触发升级。
- `deploy` 同时受窗口和在线量约束，手动执行也不能强制跳过。探测以服务用户身份运行，通过在线版本的配置模块解析进程工作目录、JSON 配置及环境变量覆盖项。凭据只用于本机指标请求。预构建完成后对同一进程读取两次 `bili_syncplay_connections`，间隔 60 秒。要求两次都不高于上限。缺失、异常或进程变化会中止。超限或窗口不足则等下轮，未命中时顺延。
- 切换只替换由本工具管理的 systemd 覆盖文件 `90-bsp-release.conf`，保留原工作目录、环境和服务身份。单节点重启会断开连接。主机复核新进程、目标版本、`/healthz` 和 `/readyz`。失败时恢复旧入口并重启验证。任务由独立 systemd 单元执行，SSH 断线时先检查 `journalctl -u bsp-delivery`。
- 出现 `/opt/bsp-releases/switch-pending.json` 时暂停后续切换。先检查日志、当前覆盖文件和服务状态。按记录的 `previous` 恢复旧文件，若为 `null` 则移除本工具创建的覆盖文件。必要时执行 `systemctl daemon-reload` 并重启应用。确认版本、就绪状态及业务恢复后，再将该标记移走归档。保留正在使用及可用于回滚的版本目录。原托管目录和配置不能删除。

本地先运行 `npm run build`，再用 `python3 -B -m unittest discover -s scripts/delivery -p 'test_*.py'` 验证接口、时间判定和回滚。测试不访问商店或生产主机。
