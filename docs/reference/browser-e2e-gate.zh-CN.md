# Chromium 合并门禁验收记录

## E2E-506 一次性验收决定

2026-12-24，维护者批准在 `main` 启用 GitHub Actions 的 `browser-e2e` 必需检查。稳定性和追踪通过，**原 100 轮耗时验收未通过**。本次仅豁免安装优化后再跑一批 100 轮的要求，接受第二批稳定性证据与优化后的两次托管实测用于这次切换。保留 [REQ-N001](../design/automated-real-browser-testing-requirements.zh-CN.md) 的 600 秒完整作业目标和 300 秒冒烟目标。例外不适用于其他批次、测试失败、缺少证据或 Redis 清理失败。

| 核查项             | 实测与判定                                                                                                                                                                                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 首批基线           | [运行 51329412481](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51329412481) 测试通过 74 轮，其中 48 轮在预算内。22 轮场景失败、4 轮超时取消。保留原始结果。                                                                                                                          |
| E2E-504 稳定性     | [第二批运行 51499596781](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781)，提交 `1d97cd9`。100 个独立作业首次尝试均通过测试，基础设施失败 0 次，未决失败 0 次，Redis 清理确认 100 次。                                                                                       |
| E2E-504 总耗时     | 97/100 轮在 600 秒内。最短 476 秒，中位数 536 秒，P95 为 589 秒，最长 667 秒。[汇总作业](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159264268251) 按原规则失败，保留 `withinBudget=false` 和 `cleanHundred=false`。                                                 |
| E2E-505 追踪       | [#347 主分支结果](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51496403515)。第二批每轮均通过 53 个场景、329 个执行组和 312 个操作键（94 个 P0、218 个 P1）的复核，覆盖 33 项需求。包括管理端、双节点清理的接收端和稳定窗口证据。                                                     |
| E2E-501 优化后抽样 | [#348 PR 作业](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51535447962/job/159271506321) 用时 545 秒，安装 20 秒。[合并后 main 作业](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51537015503/job/159276604436) 用时 549 秒，安装 21 秒。两次均在预算内，均未刷新 APT 索引。 |

第 14、34、61 轮分别耗时 663、667、643 秒，安装阶段分别用时 124、114、97 秒，其中 Ubuntu 索引下载分别占 90、76、59 秒。[#348](https://github.com/sky1wu/Bili-SyncPlay/pull/348) 改为按需安装缺失工具，并用已有客户端检查独立 Redis。两次抽样不足以确定新版本的长尾分布。后续仍按完整作业起止时间记录超预算情况，禁止用估算或重跑替换原始数据。

## 规则切换与阻断验证

[规则集 30407005](https://github.com/sky1wu/Bili-SyncPlay/rules/30407005) 只匹配 `refs/heads/main`，要求来自 GitHub Actions（应用 ID `15368`）的 `browser-e2e`，没有绕过者。原 [Protect main](https://github.com/sky1wu/Bili-SyncPlay/rules/18553583) 的签名、评审线程、线性历史、禁止删除和强推，以及 `verify`、`redis-integration`、`benchmark-baseline` 三项必需检查继续生效。

[PR #349](https://github.com/sky1wu/Bili-SyncPlay/pull/349) 按以下顺序验证切换，全程保留原始检查结果。

1. 在 `main` 的 [`browser-e2e` 通过](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51537015503/job/159276604436)后启用规则。读取实际生效的规则及 PR 必需检查列表，确认检查名称和来源。
2. 提交 `122401a` 在核验前临时移除 `journey` 的一条 `room.create/server-result`。[`browser-e2e` 拒绝该执行组](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51540542268/job/159288137306)，即便 `late-join` 验证了同一操作、[旧冒烟任务成功](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51540542295/job/159288138338)，PR 仍为 `BLOCKED`。其余五项检查全部成功。
3. 提交 `f269962` 恢复原始证据处理代码并保留回归测试。[完整矩阵通过](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51541871557/job/159292514347)，53 个场景、312 个操作键、811 条断言均有执行证据。确认四项必需检查全部成功后，才移除独立的 `browser-e2e-smoke` 作业。

完整矩阵仍先执行两条冒烟场景，再启动后续场景。保留本地 `npm run test:e2e:browser:smoke` 排障入口。GitHub 故障时按[平台故障处理流程](../development.zh-CN.md#托管平台故障)保留首次证据并暂停合并。

## 第二批首次作业

下表链接到每轮的 GitHub 作业。耗时包含环境准备、完整矩阵、上传和清理。两组列均按轮次排列。

| 轮次 | 作业 ID                                                                                           |      秒 | 轮次 | 作业 ID                                                                                           |      秒 |
| ---: | ------------------------------------------------------------------------------------------------- | ------: | ---: | ------------------------------------------------------------------------------------------------- | ------: |
|    1 | [159154765900](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159154765900) |     580 |   51 | [159206748132](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159206748132) |     579 |
|    2 | [159154766107](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159154766107) |     496 |   52 | [159206764869](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159206764869) |     532 |
|    3 | [159154765945](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159154765945) |     493 |   53 | [159208981221](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159208981221) |     524 |
|    4 | [159154765800](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159154765800) |     555 |   54 | [159210347435](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159210347435) |     553 |
|    5 | [159158799487](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159158799487) |     506 |   55 | [159211045152](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159211045152) |     502 |
|    6 | [159158823256](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159158823256) |     517 |   56 | [159211403414](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159211403414) |     524 |
|    7 | [159159310986](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159159310986) |     529 |   57 | [159213158732](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159213158732) |     563 |
|    8 | [159159518224](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159159518224) |     533 |   58 | [159214746319](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159214746319) |     538 |
|    9 | [159162911254](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159162911254) |     489 |   59 | [159214987150](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159214987150) |     522 |
|   10 | [159163027394](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159163027394) |     545 |   60 | [159215498333](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159215498333) |     530 |
|   11 | [159163591940](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159163591940) |     577 |   61 | [159217584753](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159217584753) | **643** |
|   12 | [159163822571](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159163822571) |     519 |   62 | [159219020584](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159219020584) |     543 |
|   13 | [159166784429](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159166784429) |     503 |   63 | [159219148536](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159219148536) |     530 |
|   14 | [159167330224](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159167330224) | **663** |   64 | [159219731296](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159219731296) |     500 |
|   15 | [159167901288](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159167901288) |     536 |   65 | [159222658234](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159222658234) |     581 |
|   16 | [159168127219](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159168127219) |     538 |   66 | [159223305429](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159223305429) |     535 |
|   17 | [159170713064](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159170713064) |     521 |   67 | [159223334926](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159223334926) |     500 |
|   18 | [159172047780](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159172047780) |     575 |   68 | [159223680498](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159223680498) |     477 |
|   19 | [159172294123](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159172294123) |     491 |   69 | [159227190654](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159227190654) |     531 |
|   20 | [159172463270](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159172463270) |     570 |   70 | [159227213035](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159227213035) |     580 |
|   21 | [159174794090](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159174794090) |     506 |   71 | [159227393185](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159227393185) |     556 |
|   22 | [159176221190](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159176221190) |     569 |   72 | [159227463382](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159227463382) |     574 |
|   23 | [159176640136](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159176640136) |     590 |   73 | [159231418746](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159231418746) |     512 |
|   24 | [159177034769](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159177034769) |     503 |   74 | [159231824180](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159231824180) |     574 |
|   25 | [159178876434](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159178876434) |     533 |   75 | [159231838280](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159231838280) |     579 |
|   26 | [159180802179](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159180802179) |     501 |   76 | [159232046459](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159232046459) |     544 |
|   27 | [159181078540](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159181078540) |     595 |   77 | [159235664368](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159235664368) |     531 |
|   28 | [159181386292](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159181386292) |     550 |   78 | [159236557236](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159236557236) |     558 |
|   29 | [159183148256](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159183148256) |     546 |   79 | [159236581532](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159236581532) |     511 |
|   30 | [159184820756](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159184820756) |     534 |   80 | [159236635806](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159236635806) |     587 |
|   31 | [159185767288](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159185767288) |     540 |   81 | [159240117311](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159240117311) |     567 |
|   32 | [159185830863](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159185830863) |     514 |   82 | [159240844855](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159240844855) |     491 |
|   33 | [159187453003](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159187453003) |     570 |   83 | [159241206301](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159241206301) |     567 |
|   34 | [159189040651](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159189040651) | **667** |   84 | [159241524299](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159241524299) |     508 |
|   35 | [159189896623](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159189896623) |     574 |   85 | [159244838204](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159244838204) |     515 |
|   36 | [159190039124](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159190039124) |     541 |   86 | [159244946189](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159244946189) |     476 |
|   37 | [159191938150](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159191938150) |     538 |   87 | [159245756049](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159245756049) |     517 |
|   38 | [159194193189](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159194193189) |     584 |   88 | [159245920366](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159245920366) |     491 |
|   39 | [159194197272](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159194197272) |     576 |   89 | [159248896811](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159248896811) |     525 |
|   40 | [159194320961](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159194320961) |     490 |   90 | [159249114625](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159249114625) |     587 |
|   41 | [159196072661](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159196072661) |     561 |   91 | [159250011668](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159250011668) |     538 |
|   42 | [159198088445](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159198088445) |     527 |   92 | [159250066895](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159250066895) |     510 |
|   43 | [159198609967](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159198609967) |     491 |   93 | [159253309422](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159253309422) |     571 |
|   44 | [159198671159](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159198671159) |     536 |   94 | [159254036247](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159254036247) |     586 |
|   45 | [159200332710](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159200332710) |     558 |   95 | [159254337216](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159254337216) |     518 |
|   46 | [159202116729](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159202116729) |     585 |   96 | [159254524886](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159254524886) |     583 |
|   47 | [159202373538](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159202373538) |     489 |   97 | [159258021823](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159258021823) |     579 |
|   48 | [159202790185](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159202790185) |     498 |   98 | [159258604238](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159258604238) |     519 |
|   49 | [159204693507](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159204693507) |     531 |   99 | [159258848603](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159258848603) |     589 |
|   50 | [159206251277](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159206251277) |     508 |  100 | [159259298905](https://github.com/sky1wu/Bili-SyncPlay/actions/runs/51499596781/job/159259298905) |     578 |
