/**
 * notify-lark.mjs —— 把 digest 选出的条目发到飞书群。
 *
 * 为什么单独一个文件：digest 管「选什么」，这里管「怎么送出去」。
 * 换渠道（邮件 / Telegram）只改这个文件，digest 不动。
 *
 * 通道：lark-cli 的 bot 身份发到指定 chat_id。
 * 实测（2026-11-13）：
 *   - 必须用 bin/lark-cli.exe（Windows 上 node 不能直接 spawn .cmd，踩过）
 *   - chat_id 由 im +chat-create 创建后得到，通过环境变量 LARK_CHAT_ID 传入，不进仓库
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 找 lark-cli.exe。优先环境变量，其次全局安装的默认位置。
 * 每次调用现算（不在模块加载时缓存）——CLAUDE_BIN 踩过这个坑。
 */
export function findLarkCli() {
  const cands = [
    process.env.LARK_CLI_BIN,
    // 跟着跑脚本的这个 node 走：<node dir>/node_modules/...，用户装在别处时用 LARK_CLI_BIN 覆盖
    path.join(path.dirname(process.execPath), "node_modules", "@larksuite", "cli", "bin", "lark-cli.exe"),
    path.join(process.env.APPDATA || "", "npm/node_modules/@larksuite/cli/bin/lark-cli.exe"),
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

/**
 * 把若干条 digest 候选拼成一条飞书消息。
 *
 * 2026-11-19：每条只留标题 + 正文。用户不点链接，媒体 / 日期 / 链接全部去掉——
 * 留着只会把 30 条正文挤得更难读。
 * 2026-11-20：标题改用 Markdown 加粗（`**标题**`，不再带 ▪），发送走 `--markdown`。
 * 纯文本里 `**` 只会原样显示，所以这两件事必须一起改。
 */
export function buildMessage(items, total) {
  const lines = [];
  const head = new Date().toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  lines.push(`【日报】${head}｜从 ${total} 条里挑 ${items.length} 条`);
  for (const r of items) {
    lines.push("");
    lines.push(`**${r.title || "（无标题）"}**`);
    if (r.body) {
      lines.push("");
      lines.push(r.body);
    }
  }
  return lines.join("\n");
}

/**
 * 发一条 Markdown 消息（lark-cli 会转成飞书 post 格式，`**x**` 渲染为加粗）。
 *
 * 内容走 stdin（`--markdown -`）：30 条正文 5000+ 字符，走命令行参数会撞
 * Windows 的 `Argument list too long`——llm.mjs 踩过同一个坑。
 *
 * @param {string} text
 * @param {{chatId:string, bin?:string, timeoutMs?:number}} opts
 * @returns {Promise<{ok:boolean, messageId?:string, error?:string}>}
 */
export function sendToLark(text, opts = {}) {
  const bin = opts.bin || findLarkCli();
  const chatId = opts.chatId;
  if (!bin) return Promise.resolve({ ok: false, error: "找不到 lark-cli.exe（可设 LARK_CLI_BIN）" });
  if (!chatId) return Promise.resolve({ ok: false, error: "缺 chatId（设环境变量 LARK_CHAT_ID）" });

  const argv = ["im", "+messages-send", "--chat-id", chatId, "--as", "bot", "--markdown", "-"];

  return new Promise((resolve) => {
    const child = spawn(bin, argv, { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      resolve({ ok: false, error: `lark-cli 超时（${opts.timeoutMs || 60000}ms）` });
    }, opts.timeoutMs ?? 60000);

    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message });
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        if (j.ok) return resolve({ ok: true, messageId: j.data?.message_id });
        resolve({ ok: false, error: JSON.stringify(j).slice(0, 200) });
      } catch {
        resolve({ ok: false, error: (err || out || "无输出").slice(0, 200) });
      }
    });

    child.stdin.write(text);
    child.stdin.end();
  });
}

/**
 * 读 config 里的飞书配置。chatId 不存进仓库，两个来源，环境变量优先：
 *   1. 环境变量（名字由 config.notify.lark.chatIdEnv 指定，默认 LARK_CHAT_ID）
 *   2. config.local.json 的 chatId（gitignore，给「跑在别人的进程里、拿不到环境变量」的场景）
 */
export function larkConfig() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
  const lark = cfg.notify?.lark || {};
  const envName = lark.chatIdEnv || "LARK_CHAT_ID";
  let chatId = process.env[envName] || "";
  if (!chatId) {
    const localPath = path.join(ROOT, "config.local.json");
    if (fs.existsSync(localPath)) {
      try {
        chatId = JSON.parse(fs.readFileSync(localPath, "utf8")).chatId || "";
      } catch {
        chatId = "";
      }
    }
  }
  return { ...lark, chatId };
}
