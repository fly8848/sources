/**
 * digest / llm 的纯函数单测。
 *   node --test tests/digest.test.mjs
 *
 * 2026-11-17 大砍之后只剩两件事值得测：
 *   1. parsePicks 能扛住模型的各种输出毛病（越界、重复、包代码块、缺字段）
 *   2. buildMessage 拼出来的消息不含 undefined，且带上媒体与时间
 *
 * 2026-11-19 改推送内容后：
 *   - 选稿只返回编号（标题用源标题），parsePicks 不再有 title / why
 *   - 新增 parseBodies（正文），以及 buildMessage 的「只有标题 + 正文」契约
 *
 * 已经删掉的测（连同对应机制）：层级归属、聚合器计数、静默时段、合并窗口、
 * subject 去重、游标。那些规则不存在了，测它们只会锁死已经废弃的设计。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePicks, parseBodies } from "../scripts/llm.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));

/* ---------- parsePicks ---------- */

test("parsePicks：裸 JSON", () => {
  const p = parsePicks('{"picks":[{"n":2}]}', 10);
  assert.equal(p.length, 1);
  assert.equal(p[0].n, 2);
});

test("parsePicks：模型多给了 title / why 也忽略（标题用源标题）", () => {
  const p = parsePicks('{"picks":[{"n":2,"title":"改写过的","why":"因为"}]}', 10);
  assert.deepEqual(p, [{ n: 2 }], "只该留下编号");
});

test("parsePicks：包在 ```json 代码块里", () => {
  const p = parsePicks('```json\n{"picks":[{"n":1}]}\n```', 10);
  assert.equal(p[0].n, 1);
});

test("parsePicks：前后有解释文字也能抠出来", () => {
  const p = parsePicks('挑好了：\n{"picks":[{"n":3}]}\n以上。', 10);
  assert.equal(p[0].n, 3);
});

test("parsePicks：没有 JSON 要报错，不能静默返回空", () => {
  assert.throws(() => parsePicks("抱歉我不明白", 10), /没有 JSON/);
});

test("parsePicks：缺 picks 数组要报错", () => {
  assert.throws(() => parsePicks('{"groups":[]}', 10), /没有 picks 数组/);
});

test("parsePicks：越界编号丢弃（否则 items[n-1] 会取到错条目）", () => {
  const p = parsePicks('{"picks":[{"n":0},{"n":99},{"n":5}]}', 10);
  assert.deepEqual(p.map((x) => x.n), [5], "0 和越界的 99 都应被丢弃");
});

test("parsePicks：负数与非整数编号丢弃", () => {
  const p = parsePicks('{"picks":[{"n":-1},{"n":2.5},{"n":"3"},{"n":4}]}', 10);
  assert.deepEqual(p.map((x) => x.n), [3, 4], "字符串 \"3\" 能转成整数，应保留");
});

test("parsePicks：重复编号只保留第一次", () => {
  const p = parsePicks('{"picks":[{"n":2},{"n":2}]}', 10);
  assert.equal(p.length, 1);
});

test("parsePicks：输出超过 maxItems 时截断", () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ n: i + 1 }));
  const p = parsePicks(JSON.stringify({ picks: many }), 30, 10);
  assert.equal(p.length, 10);
});

test("parsePicks：序号缺失时丢弃，不产生 undefined 编号", () => {
  const p = parsePicks('{"picks":[{},{"n":null},{"n":1}]}', 10);
  assert.deepEqual(p.map((x) => x.n), [1]);
});

/* ---------- parseBodies ---------- */

test("parseBodies：返回 编号 → {title, body}", () => {
  const m = parseBodies('{"bodies":[{"n":3,"title":"标题","body":"发生了什么"}]}', [3, 7]);
  assert.deepEqual(m.get(3), { title: "标题", body: "发生了什么" });
});

test("parseBodies：title 缺失时给空串（调用方退回源标题）", () => {
  const m = parseBodies('{"bodies":[{"n":3,"body":"正文"}]}', [3]);
  assert.equal(m.get(3).title, "");
});

test("parseBodies：不在本批请求里的编号丢弃（防串条）", () => {
  const m = parseBodies('{"bodies":[{"n":9,"body":"别批的"},{"n":3,"body":"本批的"}]}', [3, 7]);
  assert.equal(m.size, 1);
  assert.equal(m.get(3).body, "本批的");
});

test("parseBodies：模型把 bodies 写成 picks 也能认", () => {
  const m = parseBodies('{"picks":[{"n":3,"body":"正文"}]}', [3]);
  assert.equal(m.get(3).body, "正文");
});

test("parseBodies：正文里的换行压成空格（一条纯文本消息，多行会破坏排版）", () => {
  const m = parseBodies('{"bodies":[{"n":1,"body":"第一段。\\n\\n第二段。"}]}', [1]);
  assert.equal(m.get(1).body, "第一段。 第二段。");
});

test("parseBodies：空正文不收，留给调用方降级", () => {
  const m = parseBodies('{"bodies":[{"n":1,"body":"   "},{"n":2,"body":"有内容"}]}', [1, 2]);
  assert.equal(m.has(1), false);
  assert.equal(m.get(2).body, "有内容");
});

test("parseBodies：没有 bodies 数组要报错", () => {
  assert.throws(() => parseBodies('{"x":[]}', [1]), /没有 bodies 数组/);
});

test("parseBodies：重复编号只保留第一次", () => {
  const m = parseBodies('{"bodies":[{"n":1,"body":"首"},{"n":1,"body":"次"}]}', [1]);
  assert.equal(m.get(1).body, "首");
});

/* ---------- 配置 ---------- */

test("maxItems 是 30（用户 2026-11-19 定的推送数量）", () => {
  assert.equal(cfg.notify.maxItems, 30);
});

test("digest 的条数上限取自 config.notify.maxItems，不是写死", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts", "digest.mjs"), "utf8");
  assert.match(src, /argVal\("--max",\s*cfg\.notify\?\.maxItems/);
});

test("config.json 只留 schedule 之外的东西（tick 已删，schedule.tasks 不能复活）", () => {
  assert.equal(cfg.schedule, undefined, "调度不进 config，config 里不该再有任务表");
});

test("源上不再有 tier 字段", () => {
  assert.deepEqual(cfg.sources.filter((s) => "tier" in s), [], "tier 只做过注释，已删");
});

test("飞书 chatId 只从环境变量来，仓库里不存字面量", () => {
  assert.equal(cfg.notify.lark.chatId, undefined, "config 里不该出现 chatId");
  assert.match(cfg.notify.lark.chatIdEnv, /^[A-Z][A-Z0-9_]*$/);
});

test("额度源已整体删除，剩下的源没有 group 字段", () => {
  assert.equal(cfg.sources.filter((s) => s.group === "quota").length, 0, "不该再有额度源");
  assert.equal(cfg.groups, undefined, "只剩一路，groups 段已删");
});

test("日报的源白名单不能按 group 过滤（group 字段已不存在）", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts", "digest.mjs"), "utf8");
  const code = src
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
    .join("\n");
  assert.ok(!/group\s*===\s*"news"/.test(code), "按 group 过滤会让日报读到空池子");
  assert.match(code, /cfg\.sources/, "白名单应直接来自 cfg.sources");
});

test("源白名单覆盖全部配置里的源", () => {
  // 这是上一条的行为侧验证：模拟 digest 的过滤逻辑，必须一条都不落
  const ids = new Set(cfg.sources.map((s) => s.id));
  assert.equal(ids.size, cfg.sources.length);
  assert.ok(ids.size >= 10, `应有 10 个以上新闻源，实际 ${ids.size}`);
});

/* ---------- buildMessage ---------- */

test("buildMessage：每条只有标题和正文", async () => {
  const { buildMessage } = await import("../scripts/notify-lark.mjs");
  const msg = buildMessage([{ title: "微软全球宕机", body: "Outlook 与 Teams 大面积中断，报障超过十万条。" }], 42);
  assert.match(msg, /微软全球宕机/);
  assert.match(msg, /报障超过十万条/);
  assert.match(msg, /42/, "标题行要带池子大小");
  assert.ok(!msg.includes("undefined"), "消息里不能出现 undefined");
});

test("buildMessage：标题用 Markdown 加粗，且不带 ▪（2026-11-20 用户定的）", async () => {
  const { buildMessage } = await import("../scripts/notify-lark.mjs");
  const msg = buildMessage([{ title: "英伟达停供Hopper", body: "正文。" }], 100);
  assert.match(msg, /^\*\*英伟达停供Hopper\*\*$/m, "标题整行加粗");
  assert.ok(!msg.includes("▪"), "不再用 ▪ 符号");
});

test("buildMessage：标题与正文之间有空行（加粗标题独立成段）", async () => {
  const { buildMessage } = await import("../scripts/notify-lark.mjs");
  const msg = buildMessage([{ title: "T", body: "B" }], 1);
  assert.match(msg, /\*\*T\*\*\n\nB/, "加粗标题后应空一行再接正文");
});

test("buildMessage：只有标题没有正文时，不留尾部空行", async () => {
  const { buildMessage } = await import("../scripts/notify-lark.mjs");
  const msg = buildMessage([{ title: "T" }], 1);
  assert.ok(!msg.endsWith("\n"), "不该以换行结尾");
  assert.ok(!/\*\*T\*\*\n\n$/.test(msg), "没有正文就不该多出空段");
});

test("buildMessage：不再输出媒体 / 日期 / 链接（用户不点链接）", async () => {
  const { buildMessage } = await import("../scripts/notify-lark.mjs");
  const msg = buildMessage(
    [{ title: "T", body: "正文", media: "CNBC", when: "2026-11-17T01:00:00Z", link: "https://x.com/a" }],
    1
  );
  assert.ok(!/CNBC/.test(msg), "媒体不该出现");
  assert.ok(!/x\.com/.test(msg), "链接不该出现");
  assert.ok(!/11\/17/.test(msg), "日期不该出现");
});

test("buildMessage：缺字段时不崩、不吐 undefined", async () => {
  const { buildMessage } = await import("../scripts/notify-lark.mjs");
  const msg = buildMessage([{ title: "只有标题" }], 1);
  assert.match(msg, /只有标题/);
  assert.ok(!msg.includes("undefined"));
});

test("buildMessage：连标题都没有时给占位符，不留一个空行", async () => {
  const { buildMessage } = await import("../scripts/notify-lark.mjs");
  const msg = buildMessage([{}], 1);
  assert.match(msg, /（无标题）/);
});

test("buildMessage：30 条都能完整拼进去（正文不被截断）", async () => {
  const { buildMessage } = await import("../scripts/notify-lark.mjs");
  const items = Array.from({ length: 30 }, (_, i) => ({
    title: `第${i + 1}条`,
    body: "正".repeat(150),
  }));
  const msg = buildMessage(items, 700);
  assert.equal((msg.match(/正/g) || []).length, 30 * 150);
  assert.match(msg, /第30条/);
});

/* ---------- sendToLark ---------- */

test("sendToLark 缺 chatId 时明确报错，不静默", async () => {
  const { sendToLark } = await import("../scripts/notify-lark.mjs");
  // 显式给 bin：这条测的是缺 chatId 的分支，不该依赖本机装没装 lark-cli
  const r = await sendToLark("x", { bin: "lark-cli", chatId: "" });
  assert.equal(r.ok, false);
  assert.match(r.error, /chatId/);
});
