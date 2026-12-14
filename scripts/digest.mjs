#!/usr/bin/env node
/**
 * digest.mjs —— 日报脚本。按窗口（默认近 24 小时）读 archive，让 LLM 挑出最多 30 条，
 * 给每条写一段正文，发一条飞书消息。何时被调用由外部调用方安排，本脚本不记节奏。
 *
 *   node scripts/digest.mjs           打印选稿，不发
 *   node scripts/digest.mjs --send    选稿并发到飞书
 *   node scripts/digest.mjs --dry     只看会发什么，不发、不改任何状态
 *   node scripts/digest.mjs --hours 36  换回看窗口（默认 24）
 *   node scripts/digest.mjs --max 5     换条数上限（默认取 config.json 的 notify.maxItems）
 *
 * 设计（2026-11-17 砍定，2026-11-19 改推送内容）：
 *   - **单次一条**：一次运行产出一条消息；何时被调用由外部安排，代码不靠记状态来实现节奏。
 *     「别骚扰我」靠单次只出一条实现，不靠静默时段 / 最小间隔 / 去重窗口这些机制。
 *   - **无状态**：不写 notify.json，不记「上次发了什么」。单次运行一条消息，
 *     同一件事最多在相邻两次运行各出现一次——那是它在发展，不是重复。
 *   - **每条只有标题和正文**：用户不点链接，所以媒体、日期、链接、20 字理由全部去掉，
 *     腾出的长度给正文（2026-11-20 定为 60~80 字）。标题随正文一趟出：
 *     中文原样、英文译成中文、繁体转简体。
 *   - **两趟 LLM**：先只挑编号（输出小），再分批写正文（并发）。见 llm.mjs 顶部注释。
 *   - **无门槛**：不判「几家独立媒体」。读者是一个人，误报的代价是扫一眼划掉。
 *
 * 退出码：0 正常（含「没有新条目」「LLM 不可用跳过本轮」）；1 其它致命错误。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const ARCHIVE_DIR = path.join(ROOT, "archive");

const args = process.argv.slice(2);
const argVal = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : d;
};
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));

const HOURS = Number(argVal("--hours", 24));
// 条数上限以 config.json 的 notify.maxItems 为准，--max 可临时覆盖。
const MAX_ITEMS = Number(argVal("--max", cfg.notify?.maxItems ?? 30));
const SEND = args.includes("--send");
const DRY = args.includes("--dry");

const srcById = Object.fromEntries((cfg.sources || []).map((s) => [s.id, s]));

const log = (s) => console.log(`${new Date().toLocaleString("zh-CN", { hour12: false })} ${s}`);

/* ---------- 读 archive ---------- */

/**
 * 允许进日报的源 = 配置里全部源。
 *
 * 2026-11-17 之前按 `group === "news"` 过滤，因为同一个 config 里还混着额度源。
 * 额度源整体删掉之后只剩新闻一路，group 字段也一并去掉了——这时再写
 * `s.group === "news"` 会一个源都匹配不上（字段不存在），日报静默读到空池子。
 * 保留这个 Set 只是为了让 `loadArchive` 有个白名单可判，不再是分类。
 */
const newsIds = new Set((cfg.sources || []).map((s) => s.id));

function loadArchive() {
  if (!fs.existsSync(ARCHIVE_DIR)) return [];
  const out = [];
  for (const f of fs.readdirSync(ARCHIVE_DIR).filter((x) => x.endsWith(".jsonl"))) {
    const id = f.replace(/\.jsonl$/, "");
    if (!newsIds.has(id)) continue;
    for (const line of fs.readFileSync(path.join(ARCHIVE_DIR, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
  }
  return out;
}

/** `when` 是原文发布时间（RSS 里的 RFC822），缺失时退回抓取时间。 */
function parseWhen(x) {
  const raw = x.when || x.at;
  if (!raw) return null;
  const d = new Date(raw);
  return isNaN(d) ? null : d;
}

/** 同一标题保留抓取时间最新的一条（后抓到的通常链接更完整）。 */
function dedupeByTitle(items) {
  const best = new Map();
  for (const it of items) {
    const k = String(it.title || "").trim();
    if (!k) continue;
    const cur = best.get(k);
    if (!cur || (parseWhen(it)?.getTime() || 0) > (parseWhen(cur)?.getTime() || 0)) best.set(k, it);
  }
  return [...best.values()];
}

function buildPool() {
  const cutoff = Date.now() - HOURS * 3600 * 1000;
  const items = loadArchive().filter((x) => {
    const d = parseWhen(x);
    return d && d.getTime() >= cutoff;
  });
  return dedupeByTitle(items);
}

/** 媒体名：聚合器按内嵌 publisher 展开，否则用配置里的 label。 */
function mediaOf(item) {
  const src = srcById[item.sourceId] || {};
  if (src.aggregator) return item.source || item.sourceLabel || item.sourceId;
  return src.label || item.sourceId;
}

/* ---------- LLM 选稿 ---------- */

async function pick(pool) {
  const { analyze, writeBodies, saveRun } = await import("./llm.mjs");

  // 只给模型「编号 + 标题 + 媒体」。层级不传：不判独立家数之后它没有用处，
  // 传了反而让模型倾向挑「看起来权威」的源，而不是「你可能关心」的事。
  const payload = pool.map((it, i) => ({
    n: i + 1,
    title: it.title,
    media: mediaOf(it),
  }));

  const { picks, ms } = await analyze(payload, { maxItems: MAX_ITEMS });

  // 选中的条目带上摘要，第二趟写正文要用。标题一律用源标题，不用模型给的。
  const chosen = picks
    .map((p) => {
      const it = pool[p.n - 1];
      if (!it) return null;
      return {
        n: p.n,
        title: String(it.title || "").trim(),
        media: mediaOf(it),
        desc: String(it.desc || "").trim(),
      };
    })
    .filter(Boolean);

  if (!chosen.length) {
    saveRun([], { hours: HOURS, items: pool.length, ms, model: "ds41f" });
    return [];
  }

  let bodies = new Map();
  let titles = new Map();
  let bodyMs = 0;
  try {
    const r = await writeBodies(chosen, {});
    bodies = r.bodies;
    titles = r.titles;
    bodyMs = r.ms;
  } catch (e) {
    // 写正文整趟挂掉：退回素材摘要与源标题。宁可消息里是干巴的摘要，也不能一条都不发。
    log(`[正文降级] 写正文失败：${e.message}`);
  }

  // 标题：模型给的优先（中文原样 / 英文已译成中文），没给就退回源标题。
  const items = chosen.map((c) => ({
    title: titles.get(c.n) || c.title,
    body: bodies.get(c.n) || "",
  }));

  saveRun(
    chosen.map((c, i) => ({ n: c.n, srcTitle: c.title, title: items[i].title, body: items[i].body })),
    { hours: HOURS, items: pool.length, pickMs: ms, bodyMs, model: "ds41f" }
  );

  return items;
}

/* ---------- 输出 ---------- */

async function run() {
  const pool = buildPool();
  if (!pool.length) {
    log(`近 ${HOURS} 小时没有新闻条目，本轮不发`);
    return;
  }

  let picks;
  try {
    picks = await pick(pool);
  } catch (e) {
    // LLM 挂了就跳过这轮。没有状态要回滚，下一次被调用时再来。
    log(`[跳过本轮] LLM 不可用：${e.message}`);
    return;
  }

  if (!picks.length) {
    log(`LLM 看了 ${pool.length} 条，一条都没挑中，本轮不发`);
    return;
  }

  if (SEND && !DRY) {
    const { sendToLark, buildMessage, larkConfig } = await import("./notify-lark.mjs");
    const text = buildMessage(picks, pool.length);
    const res = await sendToLark(text, { chatId: larkConfig().chatId, timeoutMs: 60000 });
    if (!res.ok) {
      console.error(`[发送失败] ${res.error}`);
      return;
    }
    log(`已发送 ${picks.length} 条到飞书（${res.messageId}）`);
    return;
  }

  // 人看模式
  console.log(`\n窗口：近 ${HOURS} 小时｜池 ${pool.length} 条｜选中 ${picks.length} 条\n`);
  for (const r of picks) {
    console.log(`▪ ${r.title}`);
    if (r.body) console.log(`    ${r.body}`);
    console.log();
  }
  if (DRY) console.log("（dry-run：未发送）");
  else if (!SEND) console.log("（未发送：加 --send 才发）");
}

run().catch((e) => {
  console.error("致命错误：", e.message);
  process.exit(1);
});
