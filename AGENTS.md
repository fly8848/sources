# AGENTS.md — sources

**信源仓**：把外面发生的事情采集下来，每天挑 30 条发一条飞书日报。

一句话用途：**不用逐个网站翻，每天 21:00 一条消息知道今天发生了什么。**

## 为什么有这个仓（2026-11-13 建）

起因是订阅了 opencode Go 和 commandcode GOAT，额度变了没人通知，于是顺手做了一个通用信源。
2026-11-17 **额度那一半整体删掉了**（只剩新闻），因为额度源天然单源、命中率低，
而新闻一路跑得很稳。现在这个仓只做一件事：**新闻采集 + 每日一条日报**。

## 实测结论（别再重复验证）

| 事 | 结论 |
|---|---|
| **Google News RSS** | **一个 URL 盯任意关键词**：`news.google.com/rss/search?q=<词>&hl=zh-CN&gl=CN&ceid=CN:zh-Hans`。最省事的自选信源 |
| Google News `site:` | 任何没有 RSS 的媒体都能这样接。`site:thepaper.cn` / `site:yicai.com` 实测 200 且新鲜 |
| X 官方账号 | 读不到，登录墙。只露简介 |
| 小红书 | 页面能开但正文只有页脚（JS 渲染）；内部 API `homefeed` 返回 **406**。要逆向签名，不接 |

## 结构

| 路径 | 内容 |
|---|---|
| `config.json` | **信源表，唯一入口**：`sources` 每行一个源；`notify` 里是 `maxItems` 和 chatId 的环境变量名 |
| `scripts/watch.mjs` | 抓 + 解析 + 比对 + 落状态 + 追加存档 |
| `scripts/digest.mjs` | **一天一次的日报**：读近 24h 新闻 → LLM 挑最多 30 条 → 写正文 → 发一条飞书 |
| `scripts/llm.mjs` | LLM 调用细节：两趟提示词（选稿 / 写正文）、spawn、重试、超时、输出解析 |
| `scripts/notify-lark.mjs` | 拼消息 + 发飞书 |
| `tests/*.mjs` | 解析与拼装单测，纯函数不碰网络 |
| `state/<id>.json` | 每源**上一次**的快照，用来算 diff（gitignore） |
| `archive/<id>.jsonl` | 每源**累积**的条目，只增不改、按 link 去重（gitignore） |

## 用法

```sh
cd sources

# 采集（每 2 小时由 paseo 跑；手动也行）
node scripts/watch.mjs               # 全部源
node scripts/watch.mjs --verbose     # 每条源的抓取结果都打出来（排查用）
node scripts/watch.mjs --only cnbc,sec-nvda-8k
node scripts/watch.mjs --init        # 建基线，不报变化

# 日报
node scripts/digest.mjs              # 近 24 小时，挑最多 30 条（不发）
node scripts/digest.mjs --send       # 同上并发送（定时任务用的就是这个）
node scripts/digest.mjs --dry        # 明确标注「未发送」
node scripts/digest.mjs --hours 36   # 换回看窗口
node scripts/digest.mjs --max 5      # 临时改条数上限（默认取 config.json 的 notify.maxItems）

# 单测
node --test tests/                    # 期望 pass 60 / fail 0
```

**耗时**：选稿 67~300 秒（重试一次，超时线 480 秒）+ 写正文约 95 秒 = 整条链路 2~7 分钟。

**退出码**：0 = 正常（有变化也是 0）；1 = 至少一个源失败。定时任务看退出码，不要 grep stdout。

## 硬规则

1. **代理靠 undici 的 ProxyAgent**。Node 20 的 fetch 不读 `HTTP(S)_PROXY`（`NODE_USE_ENV_PROXY` 是 Node 24 才有的），所以 `watch.mjs` 启动时若发现代理变量，就把全局 dispatcher 换掉。谁启动它（paseo agent / 手动）都不用记得加参数。`curl` 默认读代理，所以「curl 通」证明不了「node 通」。
2. **`state/` 与 `archive/` 都不进版本库**。它们是本机运行数据。
3. **解析器宁可报「没解析出来」，不许静默丢**。
4. **只读上游**。不登录、不提交表单、不改任何远端。唯一的写是本机 `state/` 与 `archive/`。

## 信源

| id | 内容 | 备注 |
|---|---|---|
| `google-business-zh` | Google News 商业（中文）：财经/公司/股市 | 聚合器 |
| `google-world-zh` | Google News 国际（中文）：地缘政治、选举 | 聚合器 |
| `pp-site` | 澎湃新闻 | 官方 RSS 停更，用 Google News `site:` 代理；聚合器 |
| `yicai-site` | 第一财经 | 同上；聚合器 |
| `jiemian` | 界面新闻：财经商业 | 官方 RSS 新鲜 |
| `solidot` | Solidot：中文科技极客向 | 官方 RSS 新鲜 |
| `wallstreetcn` | 华尔街见闻：最快但大量转载 | 作「中文已跟进」信号 |
| `cnbc` | CNBC Top News：英文财经 | 自有采编 |
| `bbci-zh` | BBC 中文 | 自有采编 |
| `guardian-world` | Guardian World：英文国际 | 自有采编 |
| `sec-nvda-8k` | **SEC EDGAR 英伟达 8-K** | CEO 变更、财报等**原文**，比新闻快 |

### 聚合器必须标 `aggregator: true`

Google News 一个源里混着几十家媒体。标记之后，`mediaOf()` 会按内嵌 `<source>`
展开成真实 publisher——**只影响消息里显示哪家媒体**，没有别的含义。

### 国内源为什么长这样

| 源 | 实测 | 结论 |
|---|---|---|
| 澎湃官方 RSS | 用过的 `feedx.net/rss/thepaper.xml` **停在 2025-12-16** | ❌ 已换 Google News `site:thepaper.cn` |
| 界面新闻 / Solidot | 官方 RSS 时间戳新鲜 | ✅ 直接用 |
| 人民网 / 新华网 | 200 但有 100 / 300 条宣传稿 | ❌ 不加，会稀释信号 |
| 网易 / 腾讯 / 央视 RSS | 返回 0 条 | ❌ |
| 知乎日报 / 财新 / 环球 / 观网 | 403 / 0 条 | ❌ |
| AP / 路透 / 联合早报 | 403 / 404 / 403 | ❌ |
| 财新 / 36氪 / 虎嗅 | 200 但 0 条（前端渲染） | ❌ |
| **小红书** | 页脚只有备案信息；内部 API 406 | ❌ 不接，要逆向签名 |

**加一个关键词源**：`config.json` 里复制一段，改三处即可：

```json
{
  "id": "google-nvda",
  "kind": "rss-feed",
  "label": "Google News 英伟达",
  "url": "https://news.google.com/rss/search?q=英伟达&hl=zh-CN&gl=CN&ceid=CN:zh-Hans",
  "note": "关键词自选；一条 90~100 条，噪音大，靠标题自己扫"
}
```

### 为什么没接 GitHub Trending

实测 `mshibanami.github.io/GitHubTrendingRSS` 的日报/周报、`521xueweihan/HelloGitHub` 月刊都可用，
当时因为与 linux.do 的 taichuy 日报内容重叠没加。2026-11-16 移除 linux.do 后这个理由不再成立，
**要接的话照上面的关键词源写法加即可（尚未接）**。

## 读新闻时要知道的两件事

1. **一条关键词 = 90~100 条，噪音极大。** 搜「NVIDIA」会混进「联发科携手 NVIDIA」。要收窄就加 `when:7d`，或换更具体的关键词。
2. **中文政治新闻有立场偏差。** Google News 中文版是过滤过的。所以同时订了 BBC World / Guardian 英文源做对照。**看不看对面角度是你的选择，仓不做判断。**

## 日报策略（config.json 的 notify 节）

**只有一个参数**：`maxItems`（30）——一条消息最多几条。

### 推送内容：只有标题 + 正文（2026-11-19 定）

| 项 | 值 |
|---|---|
| 每条字段 | **标题 + 正文**，没有媒体、日期、链接、20 字理由 |
| 正文长度 | **60~80 字**（2026-11-20 从 100~150 缩短）；实测 30 条中位 73 字，范围 62~81 |
| 标题 | **源标题原样**，模型不重写（提示词也不再要 title 字段） |
| 条数 | 30 |
| 消息体 | 约 5400 字符 / 14 KB（UTF-8），飞书单条文本上限内 |

**为什么去掉链接**：用户明确不点链接。留着链接和媒体只会把 30 条正文挤得更难读。

### 正文从哪来：两趟 LLM

1. **选稿**（`analyze`）：只挑编号，输出极小。重试一次，超时线 480 秒。
2. **写正文**（`writeBodies`）：选中的 30 条按 10 条一批、3 批**并发**，每批一次调用。

为什么不合成一趟：30 条 × 150 字 ≈ 3000 token 输出，正是 2026-11-17 实测 205 秒的那条老路。
拆开后选稿输出只有 30 个编号，写正文并发，墙钟反而更短。

### 素材真相：池子里只有 17% 有正文（必须知道）

| 源类型 | 占 24h 池子 | RSS 里有正文吗 |
|---|---|---|
| 直连源（见闻 93%、CNBC 68%、Guardian 36%、Solidot/BBC 100%） | 约 26% | 有，作为 `desc` 存进 archive |
| 界面 | 31% | **只有 3% 有**——它多数条目的 description 是空的 |
| 4 个 Google News 聚合源（澎湃 / 第一财经 / 商业 / 国际） | 45% | **没有**，description 是「还有谁报道了这件事」的标题清单 |

实测聚合源跳转页 608KB 也抠不出原文地址（无 `data-n-au`、无 batchelor 接口），
原文页另外抓也不可靠（界面只出页脚、见闻返回 3.8KB 拦截页、CNBC/Guardian 混进导航栏）。
所以：**聚合源的正文只能凭标题写**。提示词对此的约束是「材料里没有的数字、引语、因果一律不写，
材料少就把范围写窄，不要凑字数」。质量因此是「把标题展开成两三句人能读懂的话」，
不是「介绍了原文」。要真正文得在采集时逐条抓原文页——没做，见下。

**`desc` 字段**：`watch.mjs` 从 RSS 采来、去 HTML 标签、截 1200 字，聚合源一律置空。
2026-11-19 之前采的 6403 条全没有这个字段，已按 link 回填 213 条，
其余 6190 条上游已滚出（RSS 只留最新 30~100 条），无法补——不影响次日之后的日报。

其余机制全部删除，连同它们解决、但一天一条的频率天然不存在的问题：

| 删掉的 | 原来防什么 | 为什么现在不需要 |
|---|---|---|
| `quietHours` | 半夜弹消息 | 一天只发 21:00 一条 |
| `minIntervalMinutes` | 消息太密集 | 同上 |
| `mergeWindowHours` / `seenSubjects` | 同一件事重复通知 | 同上；相邻两天各出现一次是事情在发展 |
| `minIndependentSources` / `countTiers` | 单源消息不可信 | 读者是一个人，误报代价是扫一眼划掉 |
| `tier` 字段 | 记录证据强度 | 删了门槛后没有代码读它 |
| 事件去重 | 同一事件反复出现 | 一天一条的频率下不需要状态文件 |

**一天一条由 paseo 的 cron 保证，不由代码保证。**

## 定时（paseo schedules）

| paseo schedule | cron（Asia/Shanghai） | 跑什么 |
|---|---|---|
| `sources-news` | `10 */2 * * *` | `node scripts/watch.mjs` |
| `sources-digest` | `0 21 * * *` | `node scripts/digest.mjs --send` |

paseo 每次到点**起一个新 agent**，prompt 写着「只跑这条命令、别做别的」，agent 跑完把
脚本的最后输出回给你。写这些 prompt 只有一条纪律：**说清楚不许做别的事**——
否则 agent 会顺手读代码、做分析，白烧 token。

⚠️ 日报的 prompt 里不要写死条数。条数以 `config.json` 的 `notify.maxItems` 为准，
prompt 里写「挑 10 条」会和代码打架（2026-11-19 改 30 条时就差点漏掉这句）。

### ⚠️ paseo 必须手动打开

**没有配置开机自启**（2026-11-17 定：用户自己负责启动）。含义：

- 重启电脑后，**不开 Paseo 就什么都不跑**
- 关掉 Paseo 窗口也会停——`desktop-settings.json` 里 `keepRunningAfterQuit: false`
- 停摆是**静默的**，不会有人通知你

判断它是否在跑：

```sh
paseo daemon status --json          # connectedDaemon 应为 reachable
paseo schedule ls                   # 看 nextRunAt 是否在推进
```

### 手动跑一次 / 看结果

```sh
paseo schedule inspect <id> --json  # 含最近每次运行的输出
paseo schedule run-once <id>        # 不等定时
paseo schedule logs <id>            # 看最近一次的结果
```

### 回退到 Windows 计划任务（旧方案，代码已删）

2026-11-17 之前是「一条计划任务每分钟唤醒 `tick.mjs`，tick 按 `config.json` 拉起到点的脚本」。
2026-11-18 整套删了（`tick.mjs` / `schedule.mjs` / `run.mjs` / `run-task.cmd` 及 29 条测试）。
要退回从 `4147747` 取回文件即可，踩过的坑记在这里，别重新踩：

1. **用 PowerShell `Register-ScheduledTask`，不用 `schtasks`**。schtasks 默认「电池模式停止」，且触发器 `Duration` 默认 `PT10M` + `StopAtDurationEnd=true`——10 分钟后静默停跑，CLI 没开关。注册后必须导 XML 把 `PT10M` 改 `P3650D`、`StopAtDurationEnd` 改 `false` 再覆盖一次，因为 `Register` 会把它重置回去。
2. **动作写 `wscript.exe` + 隐藏 VBS，不要写 `cmd.exe`**。cmd 是 console 子系统程序，计划任务每分钟给它开一个真窗口（闪窗 0.5 秒）。`-WindowStyle Hidden` 加在外层 PowerShell 没用。
3. **心跳文件是「触发器活着吗」的唯一可靠信号**，`schtasks` 的状态不可靠。
4. 任务属性是「只使用交互方式」：锁屏照跑，注销 / 关机不跑。

## 通知（飞书）

`digest.mjs --send` → `scripts/notify-lark.mjs` → `lark-cli im +messages-send`。

| 项 | 值 |
|---|---|
| 群 | 一个私密群，机器人需在群内 |
| chat_id | 环境变量 `LARK_CHAT_ID`（形如 `oc_...`），仓库里不存 |
| 发送身份 | `--as bot`（用户身份读不了群历史，但发消息 bot 就行） |
| 可执行文件 | `LARK_CLI_BIN` 指定；未设时找 node 同级 `node_modules/@larksuite/cli/bin/lark-cli.exe` |
| 为什么是 `.exe` | Windows 上 node 不能直接 spawn `.cmd` |

### 发送失败的处置

**发送失败 → 只打一行错误，不做别的**。没有状态要回滚，第二天 21:00 自然重来。
实测假 chatId 触发 `230001 invalid request parameter`。

### 群历史读不了（已知，不是 bug）

`lark-cli im +chat-messages-list --as bot` 返回 `230027 access denied`——机器人缺读群消息权限。
用 `--as user` 能读。**发消息不受影响**，只是没法用机器人回读做校验。

## LLM 接入

`digest.mjs` 调 `scripts/llm.mjs`，后者 spawn `claude.exe`。

| 项 | 值 |
|---|---|
| 可执行文件 | `CLAUDE_BIN` 指定；未设时找 node 同级 `node_modules/@anthropic-ai/claude-code/bin/claude.exe` |
| 为什么是 `.exe` | Windows 上 node **不能直接 spawn `.cmd`**（实测 EINVAL / ENOENT） |
| 路径写法 | **正斜杠**。反斜杠字符串会被转义吃掉（`<node-install-dir>\nodejs` → 路径被截断 + 换行） |
| prompt 传递 | **走 stdin**。命令行参数会 `Argument list too long`（几百条标题） |
| 档位 | `--effort low` |
| 超时 | 480 秒（每趟） |
| 重试 | 选稿这趟失败重试一次；写正文按批降级到 RSS 摘要 |
| 实测耗时 | 选稿：773 条挑 30 条 → 67 秒（慢时踩过 300 秒线）；写正文：30 条 3 批并发 → 95 秒 |

### 输出形态决定耗时

旧提示词要模型「为每组起标题、给理由、判值得看」，24 小时窗口 758 条会分出 74 组，
输出 3000+ token，实测 **205 秒**。2026-11-17 改成「只挑条目」，同一份输入 **22.7 秒**。

**这不是模型快慢的问题，是要它说多少话的问题。** 想让日报更慢更贵，就让它多输出。

2026-11-19 要给 30 条各写正文，输出又回到 3000+ token 量级——所以拆成「选稿 + 分批写正文」两趟，
写正文并发。同一原则：**别让单次调用的输出回到几千 token。**

**失败策略**：选稿两趟都挂 → 跳过本轮，打一行日志；写正文某批挂 → 该批退回 RSS 摘要照发。
没有游标、没有状态要回滚——第二天 21:00 自然重来。不降级到规则（那套规则代码已删）。

## 验证（判据）

```sh
node --test tests/                                            # 期望 pass 60 / fail 0
node scripts/watch.mjs                                        # 期望失败 0
node scripts/digest.mjs --max 3                               # 期望列出 3 条（标题 + 正文，不发）
```

**已验证过（2026-11-19 推送改版）**：

- 单测 49 pass / 0 fail（新增 parseBodies 8 条、desc 采集 6 条，改掉 6 条旧契约断言）
- `digest --dry` 实跑：池 791 条 → 挑 30 条 → 正文中位 134 字，最小 107 / 最大 185，
  「材料未提供」这类废话 0 条；英文标题 0 条；整条链路 79 秒（上游快时）~350 秒（上游慢时）
- 消息体 5390 字符 / 14.2 KB，30 条正文完整无截断
- archive 回填 213 条 desc，6403 条现在都有 `desc` 字段（其中 6190 条是空串，上游已滚出）

**已验证过（2026-11-18 减法）**：

- 删掉 Windows 调度全套（`tick.mjs` 292 / `schedule.mjs` 205 / `run.mjs` 55 / `run-task.cmd` 22 / `tests/tick.test.mjs` 243 行）
- 删掉 RSS 输出（`--emit` / `feed.xml`）：端口 8790 从没起过服务，阅读器没接
- 删掉 `config.json` 的 `tier` 与 `schedule.tasks`
- **修掉 `maxItems` 没接线**：之前代码写死默认 10，`config.notify.maxItems` 没人读
- 单测 32 pass / 0 fail；`digest --max 3` 实跑通（池 892 条，挑 3 条，未发送）

**已验证过（2026-11-17 日报改版）**：

- 端到端跑通：24 小时窗口、738 条池子 → LLM 挑 10 条，**22.7 秒**（改版前同一份输入 205 秒）
- 消息不含 undefined；时间非法时不打印而不是打印 Invalid Date

## 已知限制

- **45% 的条目只有标题、没有正文素材。** 4 个 Google News 聚合源（澎湃 / 第一财经 / 商业 / 国际）
  的 RSS 里没有正文，跳转页也解析不出原文地址。这些条目的正文是模型凭标题写的，
  准确但薄——只会讲「谁做了什么」，不会给背景与细节。要真正文得在采集时逐条抓原文页
  （实测界面/见闻有拦截，CNBC/Guardian 要按站点选择器清洗，成本不低）。
- **`archive/` 会一直长。** 11 个新闻源每天几百条。目前没有轮转/清理，跑几个月需要加保留策略。
- **Google News 经常 429。** 上游限流，单源失败不影响其它源；paseo agent 照实报告，不重试。
- **没有需要 cookie 的源。** 采集全走公开 RSS，无人值守不再有「cookie 过期 403」这个断点。
