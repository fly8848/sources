#!/usr/bin/env node
/**
 * watch.mjs —— 采集新闻源，落成 archive/<id>.jsonl，供 digest.mjs 出日报。
 *
 * 用法：
 *   node scripts/watch.mjs              跑全部源
 *   node scripts/watch.mjs --verbose    把每条源的抓取结果都打出来（排查用）
 *   node scripts/watch.mjs --init       只建基线，不报告变化（第一次跑用）
 *   node scripts/watch.mjs --only <id>  只跑指定源（逗号分隔）
 *
 * 副作用：写 state/<id>.json（每源一份快照）与 archive/<id>.jsonl。不改任何远端。
 * 退出码：0 = 正常（有 / 无变化都是 0）；1 = 至少一个源抓取失败。
 *
 * 代理：Google News 直连不通，必须走 127.0.0.1:7890。Node 只在**启动时**读
 * NODE_USE_ENV_PROXY，所以下面这段自举必须在任何 fetch 之前完成——它发现变量
 * 没设就带变量重新拉起自己。这样无论谁启动本脚本（计划任务 / paseo agent /
 * 手动 node），都不需要记得加环境变量。
 */

if (!process.env.NODE_USE_ENV_PROXY && !process.env.WATCH_PROXY_BOOTSTRAPPED) {
  const { spawn } = await import("node:child_process");
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      stdio: "inherit",
      env: { ...process.env, NODE_USE_ENV_PROXY: "1", WATCH_PROXY_BOOTSTRAPPED: "1" },
    });
    child.on("error", reject);
    child.on("close", (c) => resolve(c ?? 1));
  });
  process.exit(code);
}


import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const STATE_DIR = path.join(ROOT, "state");
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const args = process.argv.slice(2);
const VERBOSE = args.includes("--verbose");
const INIT = args.includes("--init");
const onlyArg = args.indexOf("--only");
const ONLY = onlyArg >= 0 ? args[onlyArg + 1].split(",").map((s) => s.trim()) : null;

/* ---------- 抓取 ---------- */

async function fetchText(url) {
  const headers = { "user-agent": UA, accept: "*/*" };
  const res = await fetch(url, { headers, redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

/* ---------- 解析器 ---------- */

const unent = (s) =>
  String(s || "")
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/**
 * 摘要去标签：RSS 的 description 是 HTML 片段，给日报当「正文素材」用，
 * 所以只留可读文字。SEC 那种双重转义（`&amp;lt;b&amp;gt;`）要再解一轮。
 */
function htmlToText(raw) {
  let s = unent(raw);
  if (/&lt;|&amp;/.test(s)) s = unent(s);
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 源站自己塞进标题里的平台名，一律剥掉。用户 2026-11-20 明确「平台不显示」，
 * 但有的源把媒体名写进了 `<title>` 本身，不由我们控制：
 *   见闻：「…（华尔街见闻）」「…｜财报见闻」
 *   界面：「…（界面新闻）」
 *   环球：「…- 环球新闻」
 * 只剥尾部的括注/竖线尾巴，且要求括号内像平台名（含「新闻/见闻/日报/网/社」等字），
 * 避免把「（OC）」「（上）」这种正常内容切掉。
 */
const PLATFORM_TAIL = /[\s]*(?:[｜|]\s*[^｜|]{2,12}|（[^（）]{2,12}）|-\s*[^-]{2,12})\s*$/;
const PLATFORM_WORDS = /新闻|见闻|日报|晚报|时报|网|社|频道|财经|财联社|观察者|环球/;

function stripPlatform(title) {
  let t = String(title || "").trim();
  for (let i = 0; i < 3; i++) {
    const m = t.match(PLATFORM_TAIL);
    if (!m || !PLATFORM_WORDS.test(m[0])) break;
    const cut = t.slice(0, m.index).trim();
    if (cut.length < 8) break; // 别把标题切没了
    t = cut;
  }
  return t;
}

/**
 * RSS / Atom 混合：抽出条目（标题、链接、时间、来源、摘要）。
 * 新闻源要求保留 link 与时间——只有标题没法点进去看。
 *
 * `desc` 是日报写正文的素材，不是给人看的字段：
 *   - 直连源（界面 / 见闻 / Guardian / CNBC / BBC / Solidot / SEC）里是真正的导语或正文开头。
 *   - 聚合源一律置空：Google News 的 description 是「还有谁报道了这件事」的标题清单
 *     （`<ol><li><a>…`），拿来当正文素材只会让模型把别人的标题揉进来。
 *     实测这四家占近 24h 池子 45%，它们的原文地址抠不出来，只能凭标题写正文。
 */
function parseFeed(xml, src) {
  const chunks = xml.includes("<item>")
    ? xml.split("<item>").slice(1)
    : xml.split("<entry>").slice(1);

  const items = chunks.slice(0, 60).map((e) => {
    const title = unent((e.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || "");
    let link = ((e.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "").trim();
    if (!link) link = ((e.match(/<link[^>]*href="([^"]+)"/) || [])[1] || "").trim();
    const when = (
      (e.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] ||
      (e.match(/<updated>([\s\S]*?)<\/updated>/) || [])[1] ||
      (e.match(/<dc:date>([\s\S]*?)<\/dc:date>/) || [])[1] ||
      ""
    ).trim();
    const source = unent((e.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || "");
    const rawDesc =
      (e.match(/<description[^>]*>([\s\S]*?)<\/description>/) || [])[1] ||
      (e.match(/<summary[^>]*>([\s\S]*?)<\/summary>/) || [])[1] ||
      "";
    // 聚合源的摘要是一串别的媒体的标题，不是这件事的内容——不要。
    const desc = src?.aggregator ? "" : htmlToText(rawDesc).slice(0, 1200);
    // Google News 的标题末尾带 " - 来源"，拆出来单独记
    const m = title.match(/^(.*)\s-\s([^-]{2,40})$/);
    const core = m ? m[1].trim() : title;
    return {
      title: stripPlatform(core),
      source: source || (m ? m[2].trim() : ""),
      link,
      when,
      desc,
    };
  });
  return {
    data: { titles: items.map((x) => x.title) },
    raw: items,
  };
}

/** 每种 kind 返回 `{ data, raw }`。现在只有新闻用的 `rss-feed`。 */
const PARSERS = {
  "rss-feed": (t, src) => parseFeed(t, src),
};

// 导出给单测；直接 node 跑时 main() 在文件末尾触发。
export { parseFeed, diffData, stripPlatform };

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

/* ---------- 比较 ---------- */

/** 只报**新增**的标题。新闻源是追加式的，标题消失不是新闻。 */
function diffData(id, prev, next) {
  const lines = [];
  if (!prev) return lines;
  const before = new Set(prev.data?.titles || []);
  for (const t of next.data?.titles || []) if (!before.has(t)) lines.push(`  新条目：${t}`);
  return lines;
}

/* ---------- 主流程 ---------- */

function statePath(id) {
  return path.join(STATE_DIR, `${id}.json`);
}

/* ---------- 存档：只增不改，供 digest.mjs 读近 24 小时 ---------- */

const ARCHIVE_DIR = path.join(ROOT, "archive");

function appendArchive(src, raw) {
  if (!raw || !raw.length) return;
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  const file = path.join(ARCHIVE_DIR, `${src.id}.jsonl`);
  const seen = new Set();
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        seen.add(JSON.parse(line).key);
      } catch {}
    }
  }
  const fresh = [];
  for (const item of raw) {
    const key = item.link || item.title;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    fresh.push({ key, ...item, sourceId: src.id, sourceLabel: src.label, at: new Date().toISOString() });
  }
  if (fresh.length) {
    fs.appendFileSync(file, fresh.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
  }
  return fresh.length;
}

function readState(id) {
  try {
    return JSON.parse(fs.readFileSync(statePath(id), "utf8"));
  } catch {
    return null;
  }
}

function writeState(id, obj) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(statePath(id), JSON.stringify(obj, null, 1) + "\n", "utf8");
}

async function runOne(src) {
  const parser = PARSERS[src.kind];
  if (!parser) throw new Error(`未知 kind: ${src.kind}`);

  const text = await fetchText(src.url);
  const parsed = parser(text, src);
  const prev = readState(src.id);
  const next = { id: src.id, label: src.label, url: src.url, kind: src.kind, fetchedAt: new Date().toISOString(), ...parsed };

  const changes = INIT ? [] : diffData(src, prev, next);
  writeState(src.id, next);
  const added = appendArchive(src, parsed.raw);

  if (VERBOSE) {
    console.log(`\n[${src.id}] ${text.length}B`);
    console.log("  data:", JSON.stringify(next.data).slice(0, 400));
    if (next.raw) console.log("  raw:", JSON.stringify(next.raw).slice(0, 300));
  }

  if (changes.length) {
    console.log(`\n★ ${src.label}`);
    console.log(`  ${src.url}`);
    for (const l of changes) console.log(l);
  } else if (VERBOSE) {
    console.log(`  (无变化)`);
  }
  return {
    id: src.id,
    label: src.label,
    url: src.url,
    ok: true,
    changed: changes.length > 0,
    changes,
    count: changes.length,
    added,
  };
}

/* ---------- 主流程 ---------- */

async function main() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
  let list = cfg.sources || [];
  if (ONLY) list = list.filter((s) => ONLY.includes(s.id));
  if (!list.length) {
    console.log(`没有匹配的源（only=${ONLY ? ONLY.join(",") : "-"}）`);
    process.exit(1);
  }

  const results = [];
  for (const src of list) {
    try {
      results.push(await runOne(src));
    } catch (e) {
      console.log(`\n✗ ${src.label}（${src.id}）抓取失败：${e.message}`);
      results.push({ id: src.id, ok: false, changed: false });
    }
  }

  const changed = results.filter((r) => r.changed).length;
  const failed = results.filter((r) => !r.ok).length;
  const added = results.reduce((n, r) => n + (r.added || 0), 0);
  const head = INIT ? "基线已建立" : changed ? `发现 ${changed} 处变化` : "no change";
  console.log(
    `\n${head}｜源 ${results.length} 个，变化 ${changed}，失败 ${failed}，新增条目 ${added}｜${new Date().toLocaleString("zh-CN")}`
  );

  // 用 exitCode 而不是 process.exit()：Node 24 在 Windows 上，fetch 的
  // keep-alive 句柄还没关就调 exit() 会触发 libuv 断言
  // （Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)）。
  // 设 exitCode 让事件循环自己收尾，退出码一样。
  process.exitCode = failed ? 1 : 0;
}

if (isMain) {
  main().catch((e) => {
    console.error("致命错误：", e);
    process.exitCode = 1;
  });
}
