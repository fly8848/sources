# sources

English | [中文](README.zh-CN.md)

A news pipeline: fetch 11 RSS feeds, let a model pick the 30 items that matter, and deliver one Lark message. Cadence is owned by an external caller; the repo makes no time or frequency promise.

This is the smallest complete version of the thing I keep getting asked to build: a messy, multi-source, real-world workflow that ends in a message a human actually reads. Not a demo notebook.

## What it does

- **Watch** — pulls 11 RSS sources (Chinese business, international, one SEC 8-K feed), diffs against the last snapshot, appends new items to an archive.
- **Digest** — on demand, reads the last 24h window, asks a model to pick at most 30 items, writes 60–80 characters per item, and sends one message.
- **Notify** — renders the message and posts it to a Lark group.

## Why it exists

It started because two API subscriptions changed their quotas and nobody told me. That half was deleted a week later: single-source quota feeds have a bad hit rate. What survived is the news side, which has run since 2026-11-13 without a gap.

Deleting half the product after a week is the point. The repo is small because the unusable half is gone, not because it was never built.

## What's in it

```
config.json              the only entry point: 11 sources + digest policy
scripts/watch.mjs        fetch, parse, diff, persist state, append archive
scripts/digest.mjs       digest: 24h window -> model -> 30 items -> Lark
scripts/llm.mjs          two prompt passes (select, write), spawn, retry, timeout
scripts/notify-lark.mjs  build the message, send it
tests/                   parser and renderer unit tests, no network
state/<id>.json          last snapshot per source, for diffing (gitignored)
archive/<id>.jsonl       append-only items, deduped by link (gitignored)
```

Two details worth stealing:

- **`config.json` is the product.** Adding a source is one object; no code change. The `note` field per source records why it's there and what it's a proxy for.
- **The diff is the feature.** Every source keeps a snapshot; a digest only ever talks about what's new since the last run, so a stale feed can't flood the message.

## Install

```sh
npm ci
```

Prerequisites:

- Node 20+.
- Model CLI: install `@anthropic-ai/claude-code` under the Node prefix, or point `CLAUDE_BIN` at the `claude` executable.
- Lark CLI: install `@larksuite/cli` under the Node prefix, or point `LARK_CLI_BIN` at the `lark-cli` executable. Create a Lark group, add the bot to it, then set `LARK_CHAT_ID` to that group's `oc_...` id; the id is deliberately not in the repo.
- Google News feeds are blocked in some regions: set `HTTPS_PROXY` and the script routes every fetch through it, so the caller does not have to remember to configure the proxy.

## Quickstart

```sh
node scripts/watch.mjs --init     # build the baseline, report nothing
node scripts/watch.mjs            # fetch and diff everything
node scripts/watch.mjs --only cnbc,sec-nvda-8k --verbose
node scripts/digest.mjs --max 3   # one digest, no send
node scripts/digest.mjs --send    # send it
npm test                          # 60 parser + renderer tests
```

## Design notes

- **Two model passes, not one.** Asking for 30 items plus 30 bodies in a single call produces 3000+ output tokens and takes minutes. Selecting only indices is small and fast; writing the bodies runs in three concurrent batches. Same model, same input, 205s becomes ~23s.
- **No state machine for delivery.** A single run produces one message, so there are no dedupe windows, no quiet hours, no retry cursors. The caller owns cadence; the code owns one run.
- **Fail loud, fail cheap.** A source that breaks returns a non-zero exit and names itself. Nothing is retried into a state file, because the next invocation is the retry.

## Known limits

- 45% of items come from Google News aggregators whose RSS carries no body text, so those summaries are written from the headline alone. Accurate, thin.
- `archive/` grows without rotation. A few months of 11 feeds needs a retention policy.
- Google News rate-limits; a single failing source does not stop the others.

## License

MIT
