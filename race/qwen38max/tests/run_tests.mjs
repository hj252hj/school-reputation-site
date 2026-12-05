// tests/run_tests.mjs —— 赛马自测（Node 原生运行，零 npm 依赖，严禁真实联网）
// 覆盖：真实缓存数据五维聚合 / 防编造校验 / LLM 异常降级 / 数据不足 / 导师卡 / 两校对比 / 三处必查自审

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  DIMENSIONS,
  normalizePost,
  classifyAndAggregateSchool,
  tierOf,
  byHeat,
  summarizeWithDeepSeek,
  verifyAndFinalizeSummary,
  verifyClaim,
  aggregateMentor,
  buildSchoolCard,
  buildCompareCard,
} from "../core/index.js";

// 全局封杀真实网络：任何走到全局 fetch 的调用立即失败
globalThis.fetch = () => {
  throw new Error("真实网络调用被测试禁止");
};

let total = 0;
let passed = 0;
const failures = [];
function check(name, cond) {
  total++;
  if (cond) {
    passed++;
    console.log("PASS  " + name);
  } else {
    failures.push(name);
    console.log("FAIL  " + name);
  }
}

// ---------- 读取真实知乎缓存（只读） ----------
const dbPath = fileURLToPath(new URL("../../../../zhihu_probe/zhihu_cache.sqlite3", import.meta.url));
const db = new DatabaseSync(dbPath, { readOnly: true });
const SCHOOLS = ["清华大学", "安徽师范大学", "芜湖职业技术学院"];
const TOPICS = ["宿舍", "食堂", "就业"];
const cacheKeyFor = (label, argv) =>
  createHash("sha256").update(label + "|" + argv.join(" "), "utf8").digest("hex");

const rawBySchool = {};
for (const school of SCHOOLS) {
  const items = [];
  for (const topic of TOPICS) {
    const q = school + " " + topic;
    const key = cacheKeyFor("知乎搜索-" + q, ["search", "zhihu", "--query", q, "--count", "10"]);
    const row = db.prepare("SELECT payload FROM resp WHERE cache_key=?").get(key);
    if (!row) throw new Error("缓存缺失: " + q);
    const payload = JSON.parse(row.payload);
    items.push(...((payload.Data || {}).Items || []));
  }
  rawBySchool[school] = items;
}
db.close();

const NOW = 1796480000; // 2026-12-05 附近的固定基准时间，保证分层可复现

// ========== A. 归一化与五维聚合（真实数据） ==========
console.log("\n===== A. 归一化与五维聚合（真实缓存数据） =====");

// A1 合成数据归一化：<em> 剥离、空作者、精选评论标注
{
  const raw = {
    ContentID: "cid-1",
    Title: "<em>清华大学</em>宿舍怎么样？",
    ContentText: "宿舍是<em>上床下桌</em>，有空调。",
    Url: "https://www.zhihu.com/x/1",
    AuthorName: "",
    EditTime: NOW - 10 * 86400,
    VoteUpCount: 0,
    CommentCount: 2,
    CommentInfoList: [{ Content: "评论一" }, { Content: "评论二" }],
  };
  const p = normalizePost(raw);
  check("A1a plainExcerpt 剥离 <em> 标签", p.plainExcerpt === "宿舍是上床下桌，有空调。");
  check("A1b title 剥离 <em> 标签", p.title === "清华大学宿舍怎么样？");
  check("A1c 空作者统一为 知乎用户", p.author === "知乎用户");
  check("A1d 精选评论提取 Content 数组", JSON.stringify(p.featuredComments) === JSON.stringify(["评论一", "评论二"]));
  check("A1e commentNote 固定文案（禁提高赞）", p.commentNote === "平台精选，非按赞排序");
  check("A1f voteUp=0 原样保留", p.voteUp === 0);
  const p2 = normalizePost({ ...raw, CommentInfoList: [], AuthorName: "某人" });
  check("A1g 无精选评论时 commentNote 为 null", p2.commentNote === null && p2.featuredComments.length === 0);
}

// A2 同校跨主题去重
{
  for (const school of SCHOOLS) {
    const rawItems = rawBySchool[school];
    const uniqUrls = new Set(rawItems.map((it) => it.Url));
    const agg = classifyAndAggregateSchool({ school, rawPosts: rawItems, nowSec: NOW });
    check(`A2 ${school} 去重后总数=${uniqUrls.size}`, agg.totalUniquePosts === uniqUrls.size);
  }
}

// A3 维度归属（独立复算关键词匹配）+ A4 排序 + A5 冷门帖保留 + A6 时间分层 + A7 精选标注
{
  const KW = {
    dorm: ["宿舍", "寝室", "室友", "宿管", "床铺", "上床下桌", "熄灯", "查寝", "独卫", "空调", "四人间", "六人间", "八人间", "洗衣", "热水"],
    food: ["食堂", "餐厅", "饭堂", "伙食", "饭菜", "外卖", "小吃", "早餐", "夜宵", "干饭", "吃饭", "菜价"],
    career: ["就业", "求职", "找工作", "实习", "校招", "秋招", "春招", "招聘", "保研", "考研", "深造", "出路", "薪资", "工资", "就业率", "毕业去向", "前途"],
    study: ["学习", "学风", "图书馆", "自习", "课程", "课堂", "考试", "绩点", "挂科", "内卷", "学术", "竞赛", "教学", "授课"],
    city: ["城市", "市区", "交通", "地铁", "公交", "高铁", "机场", "商圈", "逛街", "周边", "生活便利", "气候", "天气", "物价", "离家"],
  };
  let zeroVoteChecked = 0;
  let featuredChecked = 0;
  for (const school of SCHOOLS) {
    const agg = classifyAndAggregateSchool({ school, rawPosts: rawBySchool[school], nowSec: NOW });
    const uniq = [];
    const seen = new Set();
    for (const raw of rawBySchool[school]) {
      const p = normalizePost(raw);
      if (seen.has(p.url)) continue;
      seen.add(p.url);
      uniq.push(p);
    }
    for (const dim of DIMENSIONS) {
      const got = agg.dimensions[dim.key];
      const expected = uniq.filter((p) => KW[dim.key].some((kw) => p.title.includes(kw) || p.plainExcerpt.includes(kw)));
      const gotIds = got.posts.map((p) => p.id).sort().join("|");
      const expIds = expected.map((p) => p.id).sort().join("|");
      check(`A3 ${school}/${dim.key} 维度归属一致(${got.posts.length}条)`, gotIds === expIds);
      let sorted = true;
      for (let i = 1; i < got.posts.length; i++) {
        const a = got.posts[i - 1];
        const b = got.posts[i];
        if (a.voteUp < b.voteUp || (a.voteUp === b.voteUp && a.commentCount < b.commentCount)) sorted = false;
      }
      check(`A4 ${school}/${dim.key} voteUp降序+commentCount降序`, sorted);
      const expZero = expected.filter((p) => p.voteUp === 0).map((p) => p.id).sort().join("|");
      const gotZero = got.posts.filter((p) => p.voteUp === 0).map((p) => p.id).sort().join("|");
      if (expZero) zeroVoteChecked += expZero.split("|").length;
      check(`A5 ${school}/${dim.key} voteUp=0 冷门帖全量保留`, gotZero === expZero);
      const tiers = { recent3m: 0, within1y: 0, older: 0 };
      for (const p of got.posts) tiers[tierOf(p.editTime, NOW)] += 1;
      check(
        `A6 ${school}/${dim.key} 时间分层(按最后编辑时间)`,
        JSON.stringify(got.tierCounts) === JSON.stringify(tiers)
      );
    }
    for (const p of uniq) {
      const raw = rawBySchool[school].find((it) => it.Url === p.url);
      const hasCI = Array.isArray(raw.CommentInfoList) && raw.CommentInfoList.length > 0;
      const okNote = hasCI ? p.commentNote === "平台精选，非按赞排序" : p.commentNote === null;
      const okArr = hasCI
        ? JSON.stringify(p.featuredComments) === JSON.stringify(raw.CommentInfoList.map((c) => c.Content))
        : p.featuredComments.length === 0;
      if (okNote && okArr) featuredChecked++;
    }
    check(`A7 ${school} 精选评论标注逐条正确`, featuredChecked > 0);
  }
  check("A5x 至少验证到 1 条 voteUp=0 冷门帖", zeroVoteChecked >= 1);
}

// A8 时间分层边界
{
  check("A8a 90天整属 recent3m", tierOf(NOW - 90 * 86400, NOW) === "recent3m");
  check("A8b 91天属 within1y", tierOf(NOW - 91 * 86400, NOW) === "within1y");
  check("A8c 365天属 within1y", tierOf(NOW - 365 * 86400, NOW) === "within1y");
  check("A8d 366天属 older", tierOf(NOW - 366 * 86400, NOW) === "older");
  check("A8e 缺失时间戳属 older", tierOf(null, NOW) === "older");
}

// ========== B. 防编造校验 ==========
console.log("\n===== B. 防编造回链校验 =====");
const thuDorm = classifyAndAggregateSchool({ school: "清华大学", rawPosts: rawBySchool["清华大学"], nowSec: NOW })
  .dimensions.dorm.posts;
check("B0 清华宿舍维度样本>=3", thuDorm.length >= 3);

{
  const r1 = verifyClaim({ text: "随便一句", refs: [99] }, thuDorm);
  check("B1a 越界 ref 被拦截", r1.rejected === "ref_out_of_range");
  const r2 = verifyClaim({ text: "随便一句", refs: [] }, thuDorm);
  check("B1b 空 refs 被拦截", r2.rejected === "no_refs");
  const r3 = verifyClaim({ text: "随便一句", refs: ["abc"] }, thuDorm);
  check("B1c 非整数 ref 被拦截", r3.rejected === "ref_out_of_range");
  const r4 = verifyClaim({ text: "随便一句", refs: [-1] }, thuDorm);
  check("B1d 负数 ref 被拦截", r4.rejected === "ref_out_of_range");
}

{
  const hallucination = { text: "全校宿舍均为单人间，配备电梯与恒温泳池，还有专属健身房与私人管家服务", refs: [0, 1] };
  const r = verifyClaim(hallucination, thuDorm);
  check("B2 幻觉句（原文没有）被字面依据校验拦截", r.rejected === "no_grounding");
}

{
  const realPrefix = thuDorm[0].plainExcerpt.replace(/\s+/g, "").slice(0, 24);
  const fabricated = { text: realPrefix + "，另外每月收费764321元", refs: [0] };
  const r = verifyClaim(fabricated, thuDorm);
  check("B3a 凭空数字被数字一致性校验拦截", r.rejected === "number_not_traceable");
  const fabricatedPct = { text: realPrefix + "，该校就业率高达99%", refs: [0] };
  const r2 = verifyClaim(fabricatedPct, thuDorm);
  check("B3b 凭空百分比被拦截", r2.rejected === "number_not_traceable");
}

{
  const realPrefix = thuDorm[0].plainExcerpt.replace(/\s+/g, "").slice(0, 24);
  const forbidden = { text: realPrefix + "，高赞评论也这么说", refs: [0] };
  const r = verifyClaim(forbidden, thuDorm);
  check("B4 违规词「高赞评论」被拦截", r.rejected === "forbidden_phrase");
}

{
  const badClaims = [
    { text: "随便一句", refs: [99] },
    { text: "全校宿舍均为单人间，配备电梯与恒温泳池", refs: [0] },
    { text: thuDorm[0].plainExcerpt.slice(0, 20) + "，收费764321元", refs: [0] },
  ];
  const out = verifyAndFinalizeSummary({ claims: badClaims, posts: thuDorm, llmMeta: { model: "deepseek-chat" } });
  check("B5a 全部无效时降级为规则原文摘录", out.mode === "fallback_rule" && out.degraded === "llm");
  check("B5b 降级提示文案正确", out.notice === "以下为原文摘录，未经 AI 归纳");
  check("B5c 降级结论非空且全部带回链", out.claims.length >= 1 && out.claims.every((c) => c.citations.length > 0 && c.citations[0].url));
  const top3 = [...thuDorm].sort(byHeat).slice(0, 3).map((p) => p.url);
  check("B5d 降级取 Top3 原帖", out.claims.map((c) => c.citations[0].url).join("|") === top3.slice(0, out.claims.length).join("|"));
  const reverify = out.claims.every((c) => !verifyClaim(c, thuDorm).rejected);
  check("B5e 降级结论本身可通过校验", reverify);
}

{
  const grounded = { text: thuDorm[0].plainExcerpt.slice(0, 30), refs: [0] };
  const out = verifyAndFinalizeSummary({ claims: [grounded], posts: thuDorm });
  check("B6a 有依据的结论通过并走 llm 模式", out.mode === "llm" && out.claims.length === 1);
  check("B6b 回链字段完整", (() => {
    const c = out.claims[0].citations[0];
    return c.url === thuDorm[0].url && c.author === thuDorm[0].author && c.id === thuDorm[0].id &&
      c.voteUp === thuDorm[0].voteUp && c.commentCount === thuDorm[0].commentCount;
  })());
}

// ========== C. DeepSeek 异常降级（mock fetch，零真实网络） ==========
console.log("\n===== C. DeepSeek 异常降级 =====");
const FAKE_KEY = "***";
const mkRes = (status, body) => ({ status, json: async () => body });
const okBody = (claims) => ({ choices: [{ message: { content: JSON.stringify({ claims }) } }] });

{
  let calls = 0;
  const r = await summarizeWithDeepSeek({ school: "清华大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: "", fetchFn: () => { calls++; return mkRes(200, okBody([])); } });
  check("C1 无Key：reason=no_api_key 且不发请求", r.ok === false && r.reason === "no_api_key" && calls === 0);
}
{
  let calls = 0;
  const r = await summarizeWithDeepSeek({ school: "清华大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => { calls++; return mkRes(401, {}); } });
  check("C2 401：0重试直接降级", r.reason === "auth_failed" && calls === 1 && r.meta.attempts === 1);
}
{
  let calls = 0;
  const r = await summarizeWithDeepSeek({ school: "清华大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => { calls++; return mkRes(429, {}); } });
  check("C3 429：0重试直接降级", r.reason === "rate_limited" && calls === 1);
}
{
  let calls = 0;
  const r = await summarizeWithDeepSeek({ school: "清华大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => { calls++; return mkRes(500, {}); } });
  check("C4 500：最多重试1次后降级", r.reason === "http_5xx" && calls === 2 && r.meta.attempts === 2);
}
{
  let calls = 0;
  const hang = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
  });
  const t0 = Date.now();
  const r = await summarizeWithDeepSeek({ school: "清华大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: (...args) => { calls++; return hang(...args); }, timeoutMs: 60 });
  const elapsed = Date.now() - t0;
  check("C5 超时：降级且无死循环(2次内结束)", r.reason === "timeout" && calls === 2 && elapsed < 5000);
}
{
  let calls = 0;
  const r = await summarizeWithDeepSeek({ school: "清华大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => { calls++; return mkRes(200, { choices: [{ message: { content: "这不是JSON{{{" } }] }); } });
  check("C6 非法JSON：降级不抛异常", r.ok === false && r.reason === "invalid_json" && calls === 1);
}
{
  let calls = 0;
  const r = await summarizeWithDeepSeek({ school: "清华大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => { calls++; throw new TypeError("network down"); } });
  check("C7 网络错误：重试1次后降级", r.reason === "network_error" && calls === 2);
}
{
  const goodClaim = { text: thuDorm[0].plainExcerpt.slice(0, 30), refs: [0] };
  const r = await summarizeWithDeepSeek({ school: "清华大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => mkRes(200, okBody([goodClaim])) });
  check("C8 正常路径：ok=true 且解析出 claims", r.ok === true && r.claims.length === 1);
}
{
  const results = [];
  const hang = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
  });
  results.push(await summarizeWithDeepSeek({ school: "s", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => mkRes(401, {}) }));
  results.push(await summarizeWithDeepSeek({ school: "s", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => mkRes(429, {}) }));
  results.push(await summarizeWithDeepSeek({ school: "s", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => mkRes(500, {}) }));
  results.push(await summarizeWithDeepSeek({ school: "s", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: hang, timeoutMs: 40 }));
  results.push(await summarizeWithDeepSeek({ school: "s", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm, apiKey: FAKE_KEY, fetchFn: () => mkRes(200, { choices: [{ message: { content: "bad" } }] }) }));
  const leaked = results.some((r) => JSON.stringify(r).includes(FAKE_KEY));
  check("C9 所有失败结果均不回显 apiKey", !leaked);
}

// ========== D. 数据不足 ==========
console.log("\n===== D. 数据不足分支 =====");
{
  let calls = 0;
  const r = await summarizeWithDeepSeek({ school: "s", dimensionKey: "dorm", dimensionLabel: "宿舍", posts: thuDorm.slice(0, 2), apiKey: FAKE_KEY, fetchFn: () => { calls++; return mkRes(200, okBody([])); } });
  check("D1 posts<3：跳过LLM（insufficient_data）", r.ok === false && r.reason === "insufficient_data" && calls === 0);
}
{
  const few = rawBySchool["清华大学"].slice(0, 2);
  const agg = classifyAndAggregateSchool({ school: "清华大学", rawPosts: few, nowSec: NOW });
  const allInsufficient = DIMENSIONS.every((d) => agg.dimensions[d.key].sufficient === false && agg.dimensions[d.key].insufficientNote === "数据不足");
  check("D2 仅2条帖子时所有维度 sufficient=false 且标注数据不足", allInsufficient);
}
{
  const card = await buildSchoolCard({ school: "清华大学", rawPosts: rawBySchool["清华大学"].slice(0, 2), nowSec: NOW, llmConfig: { fetchFn: () => { throw new Error("不应触发LLM"); } } });
  const dimsOk = card.dimensions.every((d) => d.sufficient === false && d.mode === "insufficient" && d.claims.length === 0);
  check("D3 buildSchoolCard 数据不足维度不触发LLM", dimsOk);
}

// ========== E. 导师卡 ==========
console.log("\n===== E. 导师卡 =====");
{
  const mk = (id, title, text) => ({
    ContentID: id, Title: title, ContentText: text, Url: "https://www.zhihu.com/m/" + id,
    AuthorName: "用户" + id, EditTime: NOW - 5 * 86400, VoteUpCount: 10, CommentCount: 3, CommentInfoList: [],
  });
  const posts = [
    mk("p1", "推荐一位负责任的好导师", "导师人很好，非常耐心，学术强，尊重学生，有问题随时回复。"),
    mk("p2", "避雷！这个导师压榨学生", "压榨劳动力，组里有人延毕，快跑。"),
    mk("p3", "有人推荐但我觉得是压榨", "虽然有人推荐，但实际体验是被压榨。"),
    mk("p4", "这个导师怎么样", "想问问这个导师的情况。"),
  ];
  const card = aggregateMentor({ school: "清华大学", mentor: "某导师", rawPosts: posts, nowSec: NOW });
  check("E1 仅保留正面帖（避雷/压榨被剔除）", card.items.length === 1 && card.items[0].id === "p1");
  const json = JSON.stringify(card);
  const banned = ["score", "Score", "star", "Star", "rank", "Rank", "评分", "星级", "排名", "得分"];
  check("E2 输出无任何分数/星级/排名字段", !banned.some((w) => json.includes(w)));
  check("E3 固定 note 文案", card.note === "口碑推荐，非全面评价");
  check("E4 固定 disclaimer 文案", card.disclaimer === "仅收录公开正面讨论，未收录不代表负面");
  const it = card.items[0];
  check("E5 条目字段完整（url/author/editTime/voteUp/commentCount/featuredComments）",
    typeof it.url === "string" && it.author === "用户p1" && it.editTime === NOW - 5 * 86400 &&
    it.voteUp === 10 && it.commentCount === 3 && Array.isArray(it.featuredComments));
}

// ========== F. 两校对比 ==========
console.log("\n===== F. 两校对比 =====");
{
  const cardA = await buildSchoolCard({ school: "清华大学", rawPosts: rawBySchool["清华大学"], nowSec: NOW });
  const cardB = await buildSchoolCard({ school: "芜湖职业技术学院", rawPosts: rawBySchool["芜湖职业技术学院"], nowSec: NOW });
  const cmp = buildCompareCard({ cardA, cardB });
  check("F1 对比卡 5 维并排且无胜负判决", cmp.rows.length === 5 && cmp.verdict === null);
  const sufficientDims = DIMENSIONS.filter((d) =>
    cardA.dimensions.find((x) => x.key === d.key).sufficient && cardB.dimensions.find((x) => x.key === d.key).sufficient);
  check("F2 两侧均充足的维度 comparable=true", sufficientDims.every((d) => cmp.rows.find((r) => r.key === d.key).comparable === true));
  const cardSmall = await buildSchoolCard({ school: "样本不足校", rawPosts: rawBySchool["芜湖职业技术学院"].slice(0, 2), nowSec: NOW });
  const cmp2 = buildCompareCard({ cardA, cardB: cardSmall });
  check("F3 单侧样本不足：全部维度 comparable=false 且带提示", cmp2.rows.every((r) => r.comparable === false && r.note === "样本不足，不做对比"));
}

// ========== G. 三处必查自审 ==========
console.log("\n===== G. 三处必查自审 =====");
{
  const files = ["classifier.js", "summarizer.js", "verifier.js", "mentor.js", "index.js"];
  let clean = true;
  for (const f of files) {
    const src = readFileSync(new URL("../core/" + f, import.meta.url), "utf8");
    if (/sk-[A-Za-z0-9_-]{16,}/.test(src)) clean = false;
    if (/apiKey\s*[:=]\s*["'][^"']+["']/i.test(src)) clean = false;
  }
  check("G1 密钥隔离：core 源码无硬编码密钥/默认Key", clean);
}
{
  const src = readFileSync(new URL("../core/summarizer.js", import.meta.url), "utf8");
  check("G2 config 默认值：官方 endpoint 与 deepseek-chat", src.includes("https://api.deepseek.com/chat/completions") && src.includes("deepseek-chat"));
}
{
  let fetchCalled = false;
  const card = await buildSchoolCard({
    school: "清华大学",
    rawPosts: rawBySchool["清华大学"],
    nowSec: NOW,
    llmConfig: { fetchFn: () => { fetchCalled = true; return mkRes(200, okBody([])); } },
  });
  const suffDims = card.dimensions.filter((d) => d.sufficient);
  const allFallback = suffDims.every((d) => d.mode === "fallback_rule" && d.degraded === "llm" && d.notice === "以下为原文摘录，未经 AI 归纳");
  check("G3 无Key默认不产生假数据：不发请求、显式降级标记", !fetchCalled && allFallback && suffDims.length > 0);
}

// ---------- 汇总 ----------
console.log("\n========================================");
console.log(`自测结果：${passed}/${total} 通过`);
if (failures.length) {
  console.log("失败用例：");
  for (const f of failures) console.log("  - " + f);
  process.exitCode = 1;
} else {
  console.log("全部通过 ✅");
}
