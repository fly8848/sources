#!/usr/bin/env node
/**
 * llm.mjs —— 把一批新闻交给 LLM，拿回「哪几条值得看」以及「每条发生了什么」。
 *
 * 为什么单独一个文件：digest 管「读什么、发到哪」，这里管调用细节
 * （提示词、进程、超时、容错）。换模型 / 换渠道只改这个文件。
 *
 * 实测（2026-11-13，ds41f 走 CPA）：
 *   8 条 → 17s ｜ 60 条 → 32~63s ｜ 372 条 → 136s
 *   Windows 上必须用 claude.exe（.cmd 从 node spawn 不通），路径用正斜杠，
 *   prompt 走 stdin（命令行参数会 Argument list too long）。
 *
 * 2026-11-17 改：输出从「全部分组」改成「选中的 N 条」。
 * 旧设计要模型为每组起标题、给理由、判值得看——24 小时窗口 758 条会分出 74 组，
 * 输出 3000+ token，实测 205 秒，逼近 300 秒超时线。现在只吐选中的 10 条，
 * 输出降一个数量级，同一个窗口稳得多。
 *
 * 2026-11-19 改：推送只留标题 + 正文（不再有理由、媒体、日期、链接）。
 * 于是拆成两趟：
 *   1. pick()        只挑编号，输出小、跟原来一样快。
 *   2. writeBodies() 给选中的每条写正文（2026-11-20 定为 60~80 字）并润色标题，按批并发。
 * 不合成一趟是因为 30 条正文的输出会到 3000+ token，正好回到 205 秒那条老路上；
 * 拆成 3 批并发，每批输出仍是小量，墙钟时间反而更短。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 找 claude 可执行文件。优先 .exe（Windows 上 node 不能直接 spawn .cmd）。
 * 每次调用时现算，不在模块加载时缓存 —— 否则 CLAUDE_BIN 改了不生效（实测踩过）。
 */
export function findClaude() {
  const cands = [
    process.env.CLAUDE_BIN,
    // 跟着跑脚本的这个 node 走：<node dir>/node_modules/...，用户装在别处时用 CLAUDE_BIN 覆盖
    path.join(path.dirname(process.execPath), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
    path.join(process.env.APPDATA || "", "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe"),
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

/**
 * 选稿提示词。要点：
 *   - 明确「读者是一个人，不是通讯社」——不要为求稳而漏掉真事。
 *   - 合并同一件事（中英文同一件事必须合并），选其中最新的一条作代表。
 *   - 宁少勿滥：挑不出 30 条就少给，不要凑数。
 *   - 不回标题：标题直接用源标题（用户定的，模型不重写）。
 */
function buildPickSystem(maxItems) {
  return `你是新闻编辑，为一个关心「股市、公司大事、地缘政治、AI 行业」的人挑今天的新闻。

输入是一批标题，每行格式：编号. 标题（媒体）

任务：
1. 把讲**同一件事**的标题归到一起，每组只保留**信息最全**的那条作代表。
   合并要狠，按「这件事本身」判断，不是按关键词：
   - **中英文同一件事必须合并**。例：中文「Anthropic 定价 83 美元」与英文
     "Anthropic sets share price at $83" 是同一件事，二选一。
   - **起因与回应算同一件事**。例：「克里米亚大桥遭袭」与「普京称大桥遭袭后不再讨论
     海上停火」是同一起事件的进展，合并成一条（留信息更全的那条）。
   - **同一事件的不同角度算同一件事**。例：「某公司财报不及预期」与「某公司股价大跌」
     若讲的是同一份财报，合并。
   但**不同的事不要合并**：同一家公司的不同独立事件（如「停供芯片」与「管理层变动」）
   各留一条；同一主题下不同主体的事（如「伊朗袭美军基地」与「伊朗称油轮爆炸」是两起
   不同事件）各留一条。
2. 挑 ${maxItems} 条给这个人看。池子里通常有几百条，素材是够的：
   合并完重复之后如果不足 ${maxItems} 条，把标准放宽一档继续补（例如纳入稍次一级的
   公司新闻、行业数据），**目标是凑满 ${maxItems} 条**。只有确实不够时才少给。
   **宁可少给，也不要让两三条讲同一件事**——重复比数量少更让人烦。
3. 判断标准：影响面大、真新闻。排除 ETF 与基金产品行情、个股涨停板、纯生活健康类、常规统计发布。

只输出 JSON，不要解释、不要 markdown 代码块：
{"picks":[{"n":3},{"n":17}]}`;
}

/**
 * 写正文提示词。用户不点链接，整条消息只有标题和这段正文，所以要求：
 *   - 只讲「发生了什么」：谁、做了什么、数字、影响，两三句读完。
 *   - **只用给定素材**。素材里没有的数字、引语、因果一律不写——聚合源没正文，
 *     模型手上只有标题时，宁可写得概括，也不许把「合理推测」写成事实。
 *   - 不评论、不预测、不写"值得关注"这类空话。
 *   - 顺带把英文标题译成中文（用户 2026-11-19 定：中文标题原样，英文翻成中文）。
 *     同一次调用里出，不额外多跑一趟。
 */
function buildBodySystem() {
  return `你在给一个人写每日新闻简报。他只看中文，不想读英文标题，也不点链接，只读你这段文字。

对每一条做两件事：

**标题**：
- 中文标题：原样照抄，一个字都不要改。**但繁体字必须转成简体字**（如「巨頭」→「巨头」、
  「烏克蘭」→「乌克兰」），除此之外不做任何改动。
- 英文标题：翻成简洁的中文标题（25 字内），忠实原文，不夸张、不压缩掉关键信息。
- 去掉标题末尾的平台名括注（如「（界面新闻）」「｜财报见闻」「- 环球新闻」）。
- 字段名 title。

**正文**：写一段 60~80 字的中文，要求：
- 篇幅：**必须在 60~80 字之间**。这是硬性上下限，写完自己数一遍字数。
  不足 60 字：把材料里的数字、机构名、地点、时间写全，再补一句公认的背景常识
  （这家公司/这个机构是做什么的、这个指标意味着什么）。超过 80 字：删掉解释与评价。
- 只讲最硬的事实：主体、动作、关键数字或结果。**不解释意义、不铺垫背景、不写影响分析**——
  用户嫌现在的正文太长。但"不铺垫"不等于"只写标题同义句"：材料里给了数字、地点、机构名，
  就把它们写进去，这才是正文的价值。
- **只用我给的材料里的事实**。材料里没有的数字、引语、具体人名、因果推断，一律不写。
- **任何关于"材料"的话都不许出现在正文里**。不要写"材料未给出""材料没有说明""据报道"
  "暂无更多细节"之类——这既是在交代自己缺材料，又占了字数。材料少就写少一点，
  把已知的那件事说清楚就停，读者不会因为你没写而觉得缺了什么。
- **正文一律用简体中文**。素材是繁体（BBC 中文）时要转成简体，不要混用。
- 客观陈述，不评论、不预测、不用"值得关注""引发热议"这类空话。
- 纯文本，不要 markdown、不要换行符、不要"据报道"开头。

只输出 JSON，不要解释、不要 markdown 代码块：
{"bodies":[{"n":3,"title":"标题…","body":"正文…"}]}`;
}

/**
 * 第一趟：只要编号。
 *
 * 重试一次：选稿是整条日报的命门，这趟失败就什么都发不出去。实测同一个 780 条的池子，
 * 快时 67 秒、慢时踩到 300 秒超时线（上游 CPA 排队），所以超时线放到 480 秒并重试一次。
 * 两次都挂才算失败——那时整个日报跳过，第二天自然重来。
 *
 * @param {Array<{n:number,title:string,media:string}>} items
 * @param {{timeoutMs?:number, effort?:string, bin?:string, maxItems?:number}} opts
 * @returns {Promise<{picks:Array<{n:number}>, raw:string, ms:number}>}
 */
export async function analyze(items, opts = {}) {
  const bin = opts.bin || findClaude();
  if (!bin) throw new Error("找不到 claude 可执行文件（可设 CLAUDE_BIN）");
  const timeoutMs = opts.timeoutMs ?? 480000;
  const effort = opts.effort || "low";
  const maxItems = opts.maxItems ?? 30;

  const body = items
    .map((x) => `${x.n}. ${String(x.title).slice(0, 80)}（${x.media}）`)
    .join("\n");
  const prompt = `${buildPickSystem(maxItems)}\n\n新闻：\n${body}`;

  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t0 = Date.now();
    try {
      const { raw } = await callClaude(bin, prompt, timeoutMs, effort);
      const picks = parsePicks(raw, items.length, maxItems);
      return { picks, raw, ms: Date.now() - t0 };
    } catch (e) {
      lastErr = e;
      if (attempt === 1) console.error(`[选稿] 第 1 次失败（${e.message}），重试一次`);
    }
  }
  throw lastErr;
}

/**
 * 第二趟：给选中的条目写正文。按批并发，批内一次调用。
 *
 * 为什么并发而不是一条一次：30 条串行每条 10 秒就是 300 秒，正好顶到超时线。
 * 实测 3 批 × 10 条并发，墙钟约 95 秒（同一时段单批 10 条也要 95 秒——
 * 慢的是上游排队，不是批大小，所以批大小保持 10 不再上调）。
 *
 * 容错：某一批失败时，该批条目退回**素材原文**（摘要是人写的，比空着强），
 * 不让整轮日报作废。正文缺位时宁可显示摘要，也不能整条消失。
 *
 * @param {Array<{n:number,title:string,media:string,desc:string}>} items 已选中的条目
 * @param {{timeoutMs?:number, effort?:string, bin?:string, batchSize?:number}} opts
 * @returns {Promise<{bodies:Map<number,string>, titles:Map<number,string>, ms:number, failedBatches:number}>}
 */
export async function writeBodies(items, opts = {}) {
  const bin = opts.bin || findClaude();
  if (!bin) throw new Error("找不到 claude 可执行文件（可设 CLAUDE_BIN）");
  const timeoutMs = opts.timeoutMs ?? 480000;
  const effort = opts.effort || "low";
  const batchSize = opts.batchSize ?? 10;

  const batches = [];
  for (let i = 0; i < items.length; i += batchSize) batches.push(items.slice(i, i + batchSize));

  const t0 = Date.now();
  const results = await Promise.all(
    batches.map(async (batch) => {
      const body = batch
        .map((x) => {
          const material = x.desc ? `\n摘要：${x.desc.slice(0, 600)}` : "\n摘要：（无，只有标题）";
          return `${x.n}. ${x.title}（${x.media}）${material}`;
        })
        .join("\n\n");
      const prompt = `${buildBodySystem()}\n\n条目：\n${body}`;
      try {
        const { raw } = await callClaude(bin, prompt, timeoutMs, effort);
        return { batch, map: parseBodies(raw, batch.map((x) => x.n)), ok: true };
      } catch (e) {
        console.error(`[正文] 一批失败（${e.message}），该批退回 RSS 摘要`);
        return { batch, map: new Map(), ok: false };
      }
    })
  );

  const bodies = new Map();
  const titles = new Map();
  let failedBatches = 0;
  for (const r of results) {
    if (!r.ok) failedBatches++;
    for (const it of r.batch) {
      // 模型这一批失败、或漏了这一条：退回素材摘要，摘要也没有就留空。
      const wrote = r.map.get(it.n);
      bodies.set(it.n, wrote?.body || it.desc || "");
      // 标题：模型给了就用（中文原样 / 英文译好）；没给就退回源标题。
      if (wrote?.title) titles.set(it.n, wrote.title);
    }
  }
  return { bodies, titles, ms: Date.now() - t0, failedBatches };
}

/** spawn claude，prompt 走 stdin。两趟共用。 */
function callClaude(bin, prompt, timeoutMs, effort) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(bin, ["-p", "--effort", effort], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let done = false;

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        child.kill();
        reject(new Error(`LLM 超时（${Math.round(timeoutMs / 1000)}s）`));
      }
    }, timeoutMs);

    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(e);
      }
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const ms = Date.now() - t0;
      if (code !== 0) return reject(new Error(`claude 退出码 ${code}：${err.slice(0, 200)}`));
      resolve({ raw: out, ms });
    });

    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/** 从模型输出里抠出 JSON 对象。可能包 ```json 代码块或前后加话。 */
function extractJson(text) {
  let s = String(text || "").trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("输出里没有 JSON");
  return JSON.parse(s.slice(start, end + 1));
}

/**
 * 解析选稿结果。只认编号——标题用源标题，模型不给。
 *
 * 校验：`n` 必须是输入范围内的整数（否则下游 `items[n-1]` 会取错条目），
 * 越界的丢弃而不是抛错——模型偶尔多给一条，不该让整轮日报失败。
 */
export function parsePicks(text, poolSize, maxItems = 30) {
  const obj = extractJson(text);
  if (!Array.isArray(obj.picks)) throw new Error("JSON 里没有 picks 数组");

  const out = [];
  const seen = new Set();
  for (const p of obj.picks) {
    const n = Number(p?.n);
    if (!Number.isInteger(n) || n < 1 || n > poolSize) continue;
    if (seen.has(n)) continue;
    seen.add(n);
    out.push({ n });
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 解析正文结果，返回 `编号 → {title, body}`。
 *
 * 只收本批请求过的编号：模型偶尔返回别批的编号或越界值，混进来会串条。
 * 正文里的换行压成空格——消息是一条纯文本，多行正文会破坏排版。
 * title 可以为空（调用方退回源标题）；body 为空时整条不收，留给调用方降级。
 */
export function parseBodies(text, wanted) {
  const obj = extractJson(text);
  const list = Array.isArray(obj.bodies) ? obj.bodies : Array.isArray(obj.picks) ? obj.picks : null;
  if (!list) throw new Error("JSON 里没有 bodies 数组");

  const allow = new Set(wanted.map(Number));
  const out = new Map();
  for (const b of list) {
    const n = Number(b?.n);
    if (!allow.has(n) || out.has(n)) continue;
    const body = String(b.body || b.text || "").replace(/\s*\n+\s*/g, " ").trim();
    if (!body) continue;
    const title = String(b.title || "").replace(/\s*\n+\s*/g, " ").trim();
    out.set(n, { title, body });
  }
  return out;
}

/** 把结果落盘，供事后核对「这次 LLM 怎么挑的」。 */
export function saveRun(picks, meta) {
  const dir = path.join(ROOT, "state", "llm");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...meta, picks }, null, 1) + "\n", "utf8");
  return file;
}
