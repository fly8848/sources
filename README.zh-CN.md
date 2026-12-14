# sources

[English](README.md) | 中文

一条按需调用的新闻管线：采集 11 个信息源，让模型挑出最重要的 30 条，汇成一条飞书消息。节奏由外部调用方安排，仓内不承诺时点与频率。

这是那个「总有人让我帮忙做」的最小完整版：一个 messy、多来源、真实世界的工作流，最后落到一条人真的会读的消息。不是 demo notebook。

## 它做什么

- **看**：拉 11 个 RSS 源（中文商业、国际、一个 SEC 8-K feed），和上一次快照 diff，把新条目追加到归档。
- **摘**：按需读最近 24 小时窗口，让模型最多挑 30 条，每条写 60–80 字，合成一条消息。
- **发**：渲染消息，发到飞书群。

## 为什么存在

起点是两个 API 订阅改了配额，没人告诉我。那一半一周后删了：单来源配额 feed 的命中率太差。活下来的是新闻这一半，从 2026-11-13 跑到现在没断过。

一周后删掉一半产品，这就是重点。仓小是因为没用的那一半被删了，不是因为没建过。

## 里面有什么

```text
config.json              唯一入口：11 个来源 + 摘要策略
scripts/watch.mjs        抓取、解析、diff、持久化状态、追加归档
scripts/digest.mjs       日报：24h 窗口 -> 模型 -> 30 条 -> 飞书
scripts/llm.mjs          两轮 prompt（选择、写作）、spawn、重试、超时
scripts/notify-lark.mjs  组装消息并发送
tests/                   解析器与渲染器单测，不联网
state/<id>.json          每个来源的上次快照，用于 diff（gitignored）
archive/<id>.jsonl       只追加的条目，按链接去重（gitignored）
```

两个值得抄的细节：

- **`config.json` 就是产品。** 加一个来源就是加一个对象，不改代码。每个来源的 `note` 记录它为什么在这里、代表什么。
- **diff 才是功能。** 每个来源保留快照；摘要只谈上次运行之后的新内容，所以一个发霉的 feed 不会淹没消息。

## 安装

```sh
npm ci
```

前置条件：

- Node 20+。
- 模型 CLI：把 `@anthropic-ai/claude-code` 装在 Node prefix 下，或把 `CLAUDE_BIN` 指向 `claude` 可执行文件。
- 飞书 CLI：把 `@larksuite/cli` 装在 Node prefix 下，或把 `LARK_CLI_BIN` 指向 `lark-cli` 可执行文件。建一个飞书群、把机器人拉进群，再把群的 `oc_...` id 设到 `LARK_CHAT_ID`；这个 id 故意不写进仓。
- Google News 在受限地区需要 HTTP 代理：设 `HTTPS_PROXY`，脚本会让每次抓取都走它，不依赖调用者记得配代理。

## 快速开始

```sh
node scripts/watch.mjs --init     # 建基线，不报告
node scripts/watch.mjs            # 抓取并 diff 所有来源
node scripts/watch.mjs --only cnbc,sec-nvda-8k --verbose
node scripts/digest.mjs --max 3   # 生成一次摘要，不发送
node scripts/digest.mjs --send    # 发送
npm test                          # 60 个解析器 + 渲染器测试
```

## 设计说明

- **两轮模型，不是一轮。** 一次要 30 条加 30 段正文，输出 3000+ token，要几分钟。只选索引很小很快；写正文分三批并发。同一个模型、同一份输入，205 秒变约 23 秒。
- **发送没有状态机。** 单次运行产出一条消息，不需要去重窗口、安静时段、重试游标。调用方管节奏，代码管一次运行。
- **大声失败，便宜失败。** 一个来源坏了就非零退出并自报名字。不会把失败重试进状态文件，因为下一次被调用就是重试。

## 已知限制

- 45% 的条目来自 Google News 聚合，RSS 不带正文，所以那些摘要只根据标题写。准确，但薄。
- `archive/` 不轮转。11 个来源跑几个月就需要保留策略。
- Google News 会限流；单个来源失败不会停掉其他来源。

## License

MIT
