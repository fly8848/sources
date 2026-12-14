/**
 * watch.mjs 的解析单测：只测纯函数，不碰网络。
 *   node --test tests/watch.test.mjs
 *
 * 2026-11-17 起只剩新闻源（rss-feed 一种 kind）。额度源的三个解析器
 * （commandcode / opencode-go / atom-commits）连同 text-hash 已随 quota 组删除，
 * 对应的 13 条单测也一并删掉——测一个不存在的解析器只会让文件看起来还有覆盖。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { parseFeed, diffData, stripPlatform } from "../scripts/watch.mjs";

/* ---------- rss / atom 解析 ---------- */

const RSS = `<rss><channel>
<item>
  <title>微软全球大范围故障，波及 Office 与 Teams</title>
  <link>https://example.com/a</link>
  <pubDate>Mon, 17 Nov 2026 01:00:00 GMT</pubDate>
</item>
<item>
  <title>Global outage hits Microsoft services</title>
  <link>https://example.com/b</link>
  <pubDate>Mon, 17 Nov 2026 02:00:00 GMT</pubDate>
</item>
<item>
  <title>金价跌至一年新低 - 华尔街见闻</title>
  <link>https://example.com/c</link>
  <pubDate>Mon, 17 Nov 2026 03:00:00 GMT</pubDate>
</item>
</channel></rss>`;

test("rss: 中英文混排条目能取到标题与时间", () => {
  const { raw } = parseFeed(RSS);
  assert.equal(raw.length, 3);
  assert.equal(raw[0].title, "微软全球大范围故障，波及 Office 与 Teams");
  assert.match(raw[0].when, /Nov 2026/);
});

test("rss: 保留 link，否则新闻条目点不进去", () => {
  const { raw } = parseFeed(RSS);
  assert.equal(raw[0].link, "https://example.com/a");
});

test("rss: Google News 的 '标题 - 来源' 被拆开，标题里不留来源", () => {
  const { raw } = parseFeed(RSS);
  const third = raw[2];
  assert.equal(third.title, "金价跌至一年新低");
  assert.equal(third.source, "华尔街见闻");
});

test("rss: 带 - 但不像来源的长尾巴不拆（避免把标题切坏）", () => {
  const xml = `<rss><channel><item>
    <title>美联储宣布降息25个基点，市场反应平淡，分析师警告通胀风险仍存</title>
    <link>https://example.com/d</link>
  </item></channel></rss>`;
  const { raw } = parseFeed(xml);
  assert.ok(raw[0].title.includes("分析师警告通胀风险仍存"), "长标题不该被切断");
});

test("rss: Atom 的 link 是属性不是子元素", () => {
  const atom = `<feed><entry>
    <title>Atom entry title</title>
    <link rel="alternate" href="https://example.com/atom"/>
    <updated>2026-11-17T05:00:00Z</updated>
  </entry></feed>`;
  const { raw } = parseFeed(atom);
  assert.equal(raw[0].link, "https://example.com/atom");
  assert.match(raw[0].when, /2026-11-17/);
});

test("rss: CDATA 与 HTML 实体被反转义", () => {
  const xml = `<rss><channel><item>
    <title><![CDATA[芯片 &amp; 出口管制]]></title>
    <link>https://example.com/e</link>
  </item></channel></rss>`;
  const { raw } = parseFeed(xml);
  assert.equal(raw[0].title, "芯片 & 出口管制");
});

/* ---------- 摘要（日报写正文的素材） ---------- */

const RSS_WITH_DESC = `<rss><channel><item>
  <title>拼多多Q3营收1083亿元不及预期</title>
  <link>https://example.com/d1</link>
  <description><![CDATA[<p>第三季度营收基本持平，但调整后每ADS收益超预期。</p><p>净利润基本持平。</p>]]></description>
</item>
<item>
  <title>没有摘要的条目</title>
  <link>https://example.com/d2</link>
</item></channel></rss>`;

test("desc: 摘要去掉 HTML 标签只留文字（给模型当正文素材）", () => {
  const { raw } = parseFeed(RSS_WITH_DESC);
  assert.equal(raw[0].desc, "第三季度营收基本持平，但调整后每ADS收益超预期。 净利润基本持平。");
});

test("desc: 没有 description 时给空串，不产生 undefined", () => {
  const { raw } = parseFeed(RSS_WITH_DESC);
  assert.equal(raw[1].desc, "");
});

test("desc: 双重转义的实体再解一轮（SEC 的摘要长这样）", () => {
  const xml = `<rss><channel><item>
    <title>8-K</title>
    <link>https://example.com/sec</link>
    <description>&amp;lt;b&amp;gt;Filed:&amp;lt;/b&amp;gt; 2026-11-17</description>
  </item></channel></rss>`;
  const { raw } = parseFeed(xml);
  assert.match(raw[0].desc, /Filed/);
  assert.ok(!/[<>]/.test(raw[0].desc), "不该留下标签字符");
});

test("desc: 聚合源的摘要丢弃（里面是别人的标题清单，不是正文）", () => {
  const xml = `<rss><channel><item>
    <title>马上评｜15元起步，扫共享单车不该是开盲盒</title>
    <link>https://news.google.com/rss/articles/xxx</link>
    <description><![CDATA[<ol><li><a href="https://x">某媒体转载</a></li><li><a href="https://y">另一家</a></li></ol>]]></description>
  </item></channel></rss>`;
  const { raw } = parseFeed(xml, { aggregator: true });
  assert.equal(raw[0].desc, "", "聚合源摘要必须置空，否则模型会把别人的标题揉进正文");
  assert.equal(raw[0].title, "马上评｜15元起步，扫共享单车不该是开盲盒");
});

test("desc: 非聚合源保留摘要（对照组，防上面那条把开关写反）", () => {
  const xml = `<rss><channel><item>
    <title>T</title><link>https://example.com/x</link>
    <description>真的导语</description>
  </item></channel></rss>`;
  const { raw } = parseFeed(xml, { aggregator: false });
  assert.equal(raw[0].desc, "真的导语");
});

test("desc: 超长摘要被截到 1200 字（华尔街见闻一篇上万字）", () => {
  const xml = `<rss><channel><item>
    <title>T</title><link>https://example.com/x</link>
    <description>${"字".repeat(5000)}</description>
  </item></channel></rss>`;
  const { raw } = parseFeed(xml);
  assert.equal(raw[0].desc.length, 1200);
});

/* ---------- 剥平台名（用户 2026-11-20：平台不显示） ---------- */

test("stripPlatform：剥掉尾部「（华尔街见闻）」", () => {
  assert.equal(
    stripPlatform("苹果公司正开发自家AI智能体，以期与OpenAI竞争（华尔街见闻）"),
    "苹果公司正开发自家AI智能体，以期与OpenAI竞争"
  );
});

test("stripPlatform：剥掉尾部「｜财报见闻」", () => {
  assert.equal(
    stripPlatform("拼多多Q3营收1083亿元不及预期｜财报见闻"),
    "拼多多Q3营收1083亿元不及预期"
  );
});

test("stripPlatform：剥掉尾部「- 环球新闻」", () => {
  assert.equal(
    stripPlatform("伊朗军方称3艘油轮在霍尔木兹海峡东部触雷起火- 环球新闻"),
    "伊朗军方称3艘油轮在霍尔木兹海峡东部触雷起火"
  );
});

test("stripPlatform：连剥两层（括注套竖线尾巴）", () => {
  assert.equal(stripPlatform("某公司财报超预期｜财报见闻（华尔街见闻）"), "某公司财报超预期");
});

test("stripPlatform：不像平台名的括注不动（防误删内容）", () => {
  assert.equal(stripPlatform("某公司宣布裁员（约300人）"), "某公司宣布裁员（约300人）");
  assert.equal(stripPlatform("这家人工智能公司（OC）发布新模型"), "这家人工智能公司（OC）发布新模型");
});

test("stripPlatform：剥完会太短就不剥（防把标题切没）", () => {
  assert.equal(stripPlatform("短标题（界面新闻）"), "短标题（界面新闻）");
});

test("stripPlatform：没有平台名时原样返回", () => {
  assert.equal(stripPlatform("英伟达停止向中国供应Hopper芯片"), "英伟达停止向中国供应Hopper芯片");
});

test("parseFeed：标题在解析阶段就剥掉平台名", () => {
  const xml = `<rss><channel><item>
    <title>SpaceX拟发债60亿美元用于购买芯片（华尔街见闻）</title>
    <link>https://example.com/x</link>
  </item></channel></rss>`;
  const { raw } = parseFeed(xml, { aggregator: false });
  assert.equal(raw[0].title, "SpaceX拟发债60亿美元用于购买芯片");
});

/* ---------- diff ---------- */

test("diff: 两次抓取只报新增标题", () => {
  const prev = { data: { titles: ["A", "B"] } };
  const next = { data: { titles: ["A", "B", "C"] } };
  const lines = diffData({ kind: "rss-feed" }, prev, next);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /C/);
});

test("diff: 完全相同则零行", () => {
  const prev = { data: { titles: ["A"] } };
  const lines = diffData({ kind: "rss-feed" }, prev, { data: { titles: ["A"] } });
  assert.equal(lines.length, 0);
});

test("diff: 首次抓取（没有 prev）不报变化", () => {
  const lines = diffData({ kind: "rss-feed" }, null, { data: { titles: ["A"] } });
  assert.equal(lines.length, 0);
});

test("diff: 标题从列表里消失不报（新闻是追加式的）", () => {
  const prev = { data: { titles: ["A", "B"] } };
  const lines = diffData({ kind: "rss-feed" }, prev, { data: { titles: ["A"] } });
  assert.equal(lines.length, 0);
});
