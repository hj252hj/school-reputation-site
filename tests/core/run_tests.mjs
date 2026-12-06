#!/usr/bin/env node
/**
 * run_tests.mjs —— 零依赖自测（Node 原生运行，不装任何 npm 包）
 *
 * 覆盖：
 *   A. 真实缓存数据：五维聚合 / 时间分层 / 排序 / 0 赞冷门帖保留 / 精选评论标注
 *   B. 防编造校验：虚构 URL、越界 ref、幻觉句、编造数字、非法 JSON → 拦截并降级
 *   C. DeepSeek 异常降级：无 Key / 401 / 429 / 500 / 超时 / 网络错误 → 稳定降级、无死循环、无 Key 泄露
 *   D. 维度 <3 条：sufficient=false 且不触发 LLM
 *   E. 导师卡：正面保留 / 避雷压榨剔除 / 无打分排名字段 / 固定免责声明
 *   F. 两校对比：正常对比 + 单侧样本不足降级
 *   G. 安全与配置：无硬编码 Key、无 fs/path 等 Node 专属依赖、默认无 mock 假数据
 *
 * 运行：node tests/core/run_tests.mjs（针对 worker/src/core 的线上引擎；race/dsflash 为赛马存档）
 */

import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizePost,
  classifyAndAggregateSchool,
  classifyTimeLayer,
  comparePosts,
  DIMENSION_KEYS,
  DIMENSIONS,
  buildSchoolCard,
  buildCompareCard,
  summarizeWithDeepSeek,
  verifyAndFinalizeSummary,
  verifyClaim,
  aggregateMentor,
  text,
} from "../../worker/src/core/index.js";

import {
  SCHOOLS,
  TOPICS,
  loadItems,
  loadSchoolPosts,
  loadAll,
  closeDb,
  mockFetchJson,
  mockFetchRaw,
  mockFetchStatus,
  mockFetchHang,
  mockFetchThrow,
} from "./fixtures.mjs";

/* ------------------------------------------------------------ 迷你测试框架 */

let passed = 0;
let failed = 0;
const failures = [];
let currentSuite = "";

function suite(name) {
  currentSuite = name;
  console.log("\n=== " + name + " ===");
}

function ok(cond, name, detail) {
  if (cond) {
    passed++;
    console.log("  ✓ " + name);
  } else {
    failed++;
    const line = `[${currentSuite}] ${name}` + (detail ? " :: " + detail : "");
    failures.push(line);
    console.log("  ✗ " + name + (detail ? "  → " + detail : ""));
  }
}

function eq(actual, expected, name) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, name, a === e ? "" : `期望 ${e}，实际 ${a}`);
}

function section(name) {
  console.log("\n  -- " + name);
}

/* ------------------------------------------------------------ A. 真实数据 */

async function testRealData() {
  suite("A. 真实知乎缓存数据（只读 SQLite）");

  section("A1. normalizePost 字段契约");
  const sample = loadItems("清华大学", "食堂")[0];
  const p = normalizePost(sample);
  ok(typeof p.id === "string" && p.id.length > 0, "id 非空");
  eq(p.id, String(sample.ContentID), "id 取 ContentID");
  ok(!/[<>]/.test(p.plainExcerpt), "plainExcerpt 已剥离 HTML 标签");
  ok(!p.plainExcerpt.includes("<em>"), "plainExcerpt 不含 <em>");
  eq(p.url, sample.Url, "url 保留原文链接");
  ok(p.voteUp === Number(sample.VoteUpCount), "voteUp 映射自 VoteUpCount");
  ok(p.commentCount === Number(sample.CommentCount), "commentCount 映射自 CommentCount");
  ok(p.editTime === Number(sample.EditTime), "editTime 映射自 EditTime");
  ok(p.source === "zhihu_search", "source 默认 zhihu_search");

  section("A2. AuthorName 为空统一为「知乎用户」");
  // 真实三校 9 组缓存中恰好都有作者名，故用真实字段结构构造一条空作者样本验证兜底
  const emptyAuthorRaw = { ...loadItems("清华大学", "宿舍")[0], AuthorName: "" };
  eq(normalizePost(emptyAuthorRaw).author, "知乎用户", "空 AuthorName 归一为「知乎用户」");
  const nullAuthorRaw = { ...loadItems("清华大学", "宿舍")[0], AuthorName: null };
  eq(normalizePost(nullAuthorRaw).author, "知乎用户", "null AuthorName 归一为「知乎用户」");
  const blankAuthorRaw = { ...loadItems("清华大学", "宿舍")[0], AuthorName: "   " };
  eq(normalizePost(blankAuthorRaw).author, "知乎用户", "纯空白 AuthorName 归一为「知乎用户」");

  section("A3. 精选评论标注：有则「平台精选，非按赞排序」，无则空");
  let withCI = null;
  let withoutCI = null;
  for (const s of SCHOOLS) {
    for (const it of loadSchoolPosts(s)) {
      const np = normalizePost(it);
      if (np.featuredComments.length > 0 && !withCI) withCI = np;
      if (np.featuredComments.length === 0 && !withoutCI) withoutCI = np;
    }
  }
  ok(withCI !== null, "找到含 CommentInfoList 的真实样本");
  eq(withCI.commentNote, "平台精选，非按赞排序", "有精选评论时固定标注");
  ok(withCI.featuredComments.every((c) => typeof c === "string" && c.length > 0), "featuredComments 为纯文本数组");
  ok(withoutCI !== null, "找到无 CommentInfoList 的真实样本");
  eq(withoutCI.commentNote, "", "无精选评论时不标注");
  // 严禁出现「高赞评论」
  for (const s of SCHOOLS) {
    for (const it of loadSchoolPosts(s)) {
      const np = normalizePost(it);
      ok(np.commentNote !== "高赞评论", "commentNote 绝不出现「高赞评论」");
      break;
    }
    break;
  }

  section("A4. 五维聚合（清华大学，真实数据）");
  const nowSec = Math.floor(Date.now() / 1000);
  const agg = classifyAndAggregateSchool({ school: "清华大学", rawPosts: loadSchoolPosts("清华大学"), nowSec });
  ok(agg.school === "清华大学", "school 字段正确");
  eq(Object.keys(agg.dimensions), DIMENSION_KEYS, "五个维度齐全且顺序固定");
  for (const k of DIMENSION_KEYS) {
    const d = agg.dimensions[k];
    eq(d.label, DIMENSIONS[k].label, `维度 ${k} 中文标签正确`);
    ok(d.count === d.posts.length, `维度 ${k} count 与 posts 长度一致`);
    ok(d.sufficient === d.count >= 3, `维度 ${k} sufficient 与 count>=3 一致`);
    if (!d.sufficient) eq(d.insufficientNote, "数据不足", `维度 ${k} 不足时提示正确`);
    const sum = d.timeLayers.recent3m + d.timeLayers.within1y + d.timeLayers.older;
    eq(sum, d.count, `维度 ${k} 时间分层之和等于总数`);
  }

  section("A5. 排序规则：voteUp 降序 → commentCount 降序");
  for (const k of DIMENSION_KEYS) {
    const ps = agg.dimensions[k].posts;
    let sorted = true;
    for (let i = 1; i < ps.length; i++) {
      if (comparePosts(ps[i - 1], ps[i]) > 0) sorted = false;
    }
    ok(sorted, `维度 ${k} 排序正确`);
  }

  section("A6. voteUp === 0 冷门帖必须全量保留");
  let zeroTotal = 0;
  let zeroKept = 0;
  for (const s of SCHOOLS) {
    const a = classifyAndAggregateSchool({ school: s, rawPosts: loadSchoolPosts(s), nowSec });
    // 统计原始里 0 赞帖（按 id 去重）
    const rawZero = new Set();
    for (const it of loadSchoolPosts(s)) {
      if (Number(it.VoteUpCount) === 0 && it.ContentID) rawZero.add(String(it.ContentID));
    }
    zeroTotal += rawZero.size;
    // 聚合后各维 0 赞帖 id 并集
    const kept = new Set();
    for (const k of DIMENSION_KEYS) {
      for (const post of a.dimensions[k].posts) {
        if (post.voteUp === 0) kept.add(post.id);
      }
    }
    for (const id of rawZero) if (kept.has(id)) zeroKept++;
  }
  ok(zeroTotal > 0, `真实数据存在 0 赞冷门帖（${zeroTotal} 条）`);
  eq(zeroKept, zeroTotal, "0 赞冷门帖全部保留（未被赞数过滤）");

  section("A7. 时间分层边界");
  const NOW = 1800000000;
  eq(classifyTimeLayer(NOW - 90 * 86400, NOW), "recent3m", "90 天内 → recent3m");
  eq(classifyTimeLayer(NOW - 91 * 86400, NOW), "within1y", "91 天 → within1y");
  eq(classifyTimeLayer(NOW - 365 * 86400, NOW), "within1y", "365 天 → within1y");
  eq(classifyTimeLayer(NOW - 366 * 86400, NOW), "older", "366 天 → older");
  eq(classifyTimeLayer(0, NOW), "older", "缺失时间戳 → older");
  eq(classifyTimeLayer(undefined, NOW), "older", "undefined 时间戳 → older");

  section("A8. 跨主题去重（同 id 只出现一次）");
  const all = loadSchoolPosts("清华大学");
  const a2 = classifyAndAggregateSchool({ school: "清华大学", rawPosts: all, nowSec });
  for (const k of DIMENSION_KEYS) {
    const ids = a2.dimensions[k].posts.map((x) => x.id);
    eq(new Set(ids).size, ids.length, `维度 ${k} 无重复 id`);
  }
  const allIds = a2.allPosts.map((x) => x.id);
  eq(new Set(allIds).size, allIds.length, "全量帖子无重复 id");
}

/* ------------------------------------------------------------ B. 防编造 */

function testAntiFabrication() {
  suite("B. 防编造回链校验");

  const posts = [
    normalizePost({
      ContentID: "1",
      Title: "清华宿舍体验",
      ContentText: "宿舍是四人间，上床下桌，有空调和独立卫浴，晚上十一点熄灯。",
      Url: "https://www.zhihu.com/answer/1",
      AuthorName: "甲",
      VoteUpCount: 120,
      CommentCount: 8,
      EditTime: 1790000000,
    }),
    normalizePost({
      ContentID: "2",
      Title: "清华食堂价格",
      ContentText: "食堂一荤一素大约12元，早餐三块钱就能吃饱，味道还不错。",
      Url: "https://www.zhihu.com/answer/2",
      AuthorName: "乙",
      VoteUpCount: 88,
      CommentCount: 5,
      EditTime: 1791000000,
    }),
    normalizePost({
      ContentID: "3",
      Title: "清华就业情况",
      ContentText: "计算机专业校招 offer 不少，实习机会多，保研率也挺高。",
      Url: "https://www.zhihu.com/answer/3",
      AuthorName: "丙",
      VoteUpCount: 66,
      CommentCount: 3,
      EditTime: 1792000000,
    }),
  ];

  section("B1. 正常可回链结论通过");
  const good = verifyClaim(
    { text: "宿舍是四人间，上床下桌，有空调和独立卫浴", refs: [0] },
    posts
  );
  ok(good.ok, "有原文依据的结论通过", good.reason);
  ok(Array.isArray(good.citations) && good.citations.length === 1, "挂载回链数组");
  eq(good.citations[0].url, "https://www.zhihu.com/answer/1", "回链 url 指向引用原帖");
  eq(good.citations[0].author, "甲", "回链带 author");

  section("B2. refs 为空 / 越界 → 丢弃");
  const noRef = verifyClaim({ text: "宿舍条件很好", refs: [] }, posts);
  ok(!noRef.ok && noRef.reason === "no_refs", "空 refs 被拦截", noRef.reason);
  const oob = verifyClaim({ text: "宿舍条件很好", refs: [99] }, posts);
  ok(!oob.ok && oob.reason === "ref_out_of_range", "越界 ref 被拦截", oob.reason);
  const neg = verifyClaim({ text: "宿舍条件很好", refs: [-1] }, posts);
  ok(!neg.ok && neg.reason === "ref_out_of_range", "负数 ref 被拦截", neg.reason);

  section("B3. 虚构 URL（引用帖无 url）→ 丢弃");
  const noUrlPosts = [{ ...posts[0], url: "" }, posts[1], posts[2]];
  const fakeUrl = verifyClaim({ text: "宿舍是四人间", refs: [0] }, noUrlPosts);
  ok(!fakeUrl.ok && fakeUrl.reason === "ref_url_missing", "引用帖缺 url 被拦截", fakeUrl.reason);

  section("B4. 幻觉句（原文没说）→ 拦截");
  const hallucination = verifyClaim(
    { text: "清华宿舍配备了地暖和新风系统，冬天非常舒适", refs: [0] },
    posts
  );
  ok(!hallucination.ok, "原文没有的幻觉句被拦截", hallucination.reason);
  ok(
    hallucination.reason === "insufficient_literal_support",
    "拦截原因为字面依据不足",
    hallucination.reason
  );

  section("B5. 编造数字 → 拦截");
  const fakeNum = verifyClaim(
    { text: "宿舍是四人间，上床下桌，每年住宿费只要800元", refs: [0] },
    posts
  );
  ok(!fakeNum.ok, "原文没有的数字被拦截", fakeNum.reason);
  ok(String(fakeNum.reason).startsWith("unsupported_number"), "拦截原因为数字无法追溯", fakeNum.reason);

  const realNum = verifyClaim({ text: "食堂一荤一素大约12元", refs: [1] }, posts);
  ok(realNum.ok, "原文存在的数字 12 通过", realNum.reason);

  section("B6. 合规词 → 拦截");
  const banned = verifyClaim({ text: "宿舍是四人间，高赞评论都说好", refs: [0] }, posts);
  ok(!banned.ok && String(banned.reason).startsWith("banned_phrase"), "「高赞评论」被拦截", banned.reason);
  const rank = verifyClaim({ text: "宿舍是四人间，排名第一", refs: [0] }, posts);
  ok(!rank.ok && String(rank.reason).startsWith("banned_phrase"), "「排名」被拦截", rank.reason);

  section("B7. 全部被拦 → 自动降级为规则原文摘录");
  const allBad = verifyAndFinalizeSummary({
    claims: [
      { text: "清华宿舍有地暖，冬天非常舒适", refs: [0] },
      { text: "宿舍评分五星，排名第一", refs: [0] },
    ],
    posts,
    llmMeta: { ok: true },
  });
  eq(allBad.mode, "fallback_rule", "降级模式正确");
  eq(allBad.degraded, "llm", "degraded 标记为 llm");
  eq(allBad.notice, "以下为原文摘录，未经 AI 归纳", "降级提示固定");
  ok(allBad.claims.length > 0 && allBad.claims.length <= 3, "降级取 Top 3 以内");
  ok(allBad.claims.every((c) => c.citations && c.citations.length === 1), "降级结论逐条绑定回链");
  ok(
    allBad.claims.every((c) => c.citations[0].url && c.citations[0].author),
    "降级回链带 url 与 author"
  );
  eq(allBad.stats.accepted, 0, "有效结论为 0 触发降级");

  section("B8. 部分通过：保留有效、丢弃无效");
  const mixed = verifyAndFinalizeSummary({
    claims: [
      { text: "宿舍是四人间，上床下桌，有空调和独立卫浴", refs: [0] },
      { text: "宿舍配备地暖和新风系统", refs: [0] },
    ],
    posts,
    llmMeta: { ok: true },
  });
  eq(mixed.mode, "llm", "有有效结论时不降级");
  eq(mixed.stats.accepted, 1, "保留 1 条有效结论");
  eq(mixed.stats.rejected, 1, "丢弃 1 条无效结论");

  section("B9. 样本 <3 → insufficient，不做归纳");
  const few = verifyAndFinalizeSummary({ claims: [{ text: "x", refs: [0] }], posts: posts.slice(0, 2) });
  eq(few.sufficient, false, "sufficient=false");
  eq(few.mode, "insufficient", "mode=insufficient");
  eq(few.claims, [], "claims 为空");
  eq(few.notice, "样本少于 3 条，数据不足，不做归纳", "不足提示固定");

  section("B10. 补充摘录：先过滤后截断，重复项不占名额（回归 P2-1）");
  // 目标缺口 = 2 条（LLM 只给出 1 条有效结论）。
  // 前两帖高赞，但正文与已接受的 LLM 结论重复；后两帖才是不重复的合格摘录。
  // 若按「缺口数先截断再过滤」，前两条会被重复项吃掉，只补到 0 条（总数停在 1）。
  const dupText = "宿舍是四人间，上床下桌，有空调和独立卫浴";
  const dupPosts = [
    normalizePost({ ContentID: "11", Title: "宿舍条件", ContentText: dupText + "。", Url: "https://www.zhihu.com/answer/11", AuthorName: "甲", VoteUpCount: 999, CommentCount: 50, EditTime: 1793000000 }),
    normalizePost({ ContentID: "12", Title: "宿舍条件", ContentText: dupText + "。", Url: "https://www.zhihu.com/answer/12", AuthorName: "乙", VoteUpCount: 888, CommentCount: 40, EditTime: 1792900000 }),
    normalizePost({ ContentID: "13", Title: "宿舍热水", ContentText: "宿舍热水供应到晚上十一点。", Url: "https://www.zhihu.com/answer/13", AuthorName: "丙", VoteUpCount: 10, CommentCount: 1, EditTime: 1792800000 }),
    normalizePost({ ContentID: "14", Title: "宿舍宿管", ContentText: "宿舍宿管查寝比较严格。", Url: "https://www.zhihu.com/answer/14", AuthorName: "丁", VoteUpCount: 8, CommentCount: 1, EditTime: 1792700000 }),
  ];
  const fill = verifyAndFinalizeSummary({
    claims: [{ text: dupText, refs: [0] }],
    posts: dupPosts,
    keywords: DIMENSIONS.dorm.keywords,
    dimensionKey: "dorm",
    llmMeta: { ok: true },
  });
  eq(fill.mode, "llm", "确实走 LLM 补充摘录分支（不是整段降级）");
  eq(fill.stats.accepted, 1, "LLM 结论通过校验，进入补充摘录分支");
  eq(fill.claims.length, 3, "重复项不占名额，能补满 3 条");
  ok(
    fill.claims.some((c) => c.text.includes("热水")),
    "补进来的必须是后面那条不重复的摘录",
    JSON.stringify(fill.claims.map((c) => c.text))
  );

  section("B11. 补充摘录后按引用帖最高赞同排序（回归 P2-2）");
  // accepted 元素没有顶层 voteUp（在 citations[*].voteUp 里），
  // 排序若直接读 a.voteUp 恒为 0、是空操作，顺序会停在「LLM 结论 + 按赞补入」的追加序。
  // 这里让 LLM 结论引用最低赞帖，补充摘录按赞插入，最终必须整体按赞降序。
  const sortPosts = [
    normalizePost({ ContentID: "21", Title: "宿舍热水", ContentText: "宿舍热水供应到晚上十一点。", Url: "https://www.zhihu.com/answer/21", AuthorName: "甲", VoteUpCount: 5, CommentCount: 1, EditTime: 1793000000 }),
    normalizePost({ ContentID: "22", Title: "宿舍空调", ContentText: "宿舍空调是格力品牌，制冷效果不错。", Url: "https://www.zhihu.com/answer/22", AuthorName: "乙", VoteUpCount: 700, CommentCount: 20, EditTime: 1792900000 }),
    normalizePost({ ContentID: "23", Title: "宿舍独卫", ContentText: "宿舍独卫很干净，每天有人打扫。", Url: "https://www.zhihu.com/answer/23", AuthorName: "丙", VoteUpCount: 50, CommentCount: 3, EditTime: 1792800000 }),
  ];
  const sorted = verifyAndFinalizeSummary({
    claims: [{ text: "宿舍热水供应到晚上十一点", refs: [0] }],
    posts: sortPosts,
    keywords: DIMENSIONS.dorm.keywords,
    dimensionKey: "dorm",
    llmMeta: { ok: true },
  });
  eq(sorted.mode, "llm", "确实走 LLM 补充摘录分支");
  eq(sorted.stats.accepted, 1, "LLM 结论通过校验");
  const topVoteOf = (c) => Math.max(0, ...((c.citations || []).map((x) => Number(x.voteUp) || 0)));
  const votes = sorted.claims.map(topVoteOf);
  eq(sorted.claims.length, 3, "三条结论齐备");
  ok(
    votes.every((v, i) => i === 0 || votes[i - 1] >= v),
    "结论按引用帖最高赞同降序排列",
    JSON.stringify(votes)
  );
}

/* ------------------------------------------------------------ C. 异常降级 */

async function testLlmDegrade() {
  suite("C. DeepSeek 异常降级（mock fetch，绝不联网）");

  const posts = [
    normalizePost({ ContentID: "1", Title: "宿舍", ContentText: "宿舍是四人间有空调", Url: "u1", VoteUpCount: 10, CommentCount: 1, EditTime: 1790000000 }),
    normalizePost({ ContentID: "2", Title: "食堂", ContentText: "食堂饭菜便宜好吃", Url: "u2", VoteUpCount: 8, CommentCount: 2, EditTime: 1791000000 }),
    normalizePost({ ContentID: "3", Title: "就业", ContentText: "就业机会挺多", Url: "u3", VoteUpCount: 6, CommentCount: 3, EditTime: 1792000000 }),
  ];
  const base = { school: "测试大学", dimensionKey: "dorm", dimensionLabel: "宿舍", posts };

  section("C1. 无 Key → 立即降级，不发请求");
  const noKeyFetch = mockFetchJson({ claims: [] });
  const r1 = await summarizeWithDeepSeek({ ...base, apiKey: "", fetchFn: noKeyFetch });
  ok(!r1.ok && r1.reason === "no_api_key", "无 Key 返回 no_api_key", r1.reason);
  eq(noKeyFetch.state.calls, 0, "无 Key 时零网络调用");

  section("C2. posts < 3 → 不调 LLM");
  const fewFetch = mockFetchJson({ claims: [] });
  const r2 = await summarizeWithDeepSeek({ ...base, posts: posts.slice(0, 2), apiKey: "k", fetchFn: fewFetch });
  ok(!r2.ok && r2.reason === "insufficient_data", "样本不足返回 insufficient_data", r2.reason);
  eq(fewFetch.state.calls, 0, "样本不足时零网络调用");

  section("C3. 401 鉴权失败 → 0 重试");
  const f401 = mockFetchStatus(401);
  const r401 = await summarizeWithDeepSeek({ ...base, apiKey: "FAKE_TEST_KEY_401_0000000000", fetchFn: f401 });
  ok(!r401.ok && r401.reason === "auth_error", "401 返回 auth_error", r401.reason);
  eq(f401.state.calls, 1, "401 只请求 1 次，不重试");

  section("C4. 429 限流 → 0 重试");
  const f429 = mockFetchStatus(429);
  const r429 = await summarizeWithDeepSeek({ ...base, apiKey: "k", fetchFn: f429 });
  ok(!r429.ok && r429.reason === "rate_limited", "429 返回 rate_limited", r429.reason);
  eq(f429.state.calls, 1, "429 只请求 1 次，不重试");

  section("C5. 500 → 最多 1 次重试后降级");
  const f500 = mockFetchStatus(500);
  const r500 = await summarizeWithDeepSeek({ ...base, apiKey: "k", fetchFn: f500 });
  ok(!r500.ok && r500.reason === "server_error", "500 返回 server_error", r500.reason);
  eq(f500.state.calls, 2, "500 请求 2 次（1 次 + 1 次重试）后放弃");

  section("C6. 超时 → 有限重试后降级");
  const fHang = mockFetchHang();
  const t0 = Date.now();
  const rTimeout = await summarizeWithDeepSeek({ ...base, apiKey: "k", fetchFn: fHang, timeoutMs: 60 });
  const elapsed = Date.now() - t0;
  ok(!rTimeout.ok && rTimeout.reason === "timeout", "超时返回 timeout", rTimeout.reason);
  ok(fHang.state.calls <= 2, "超时请求次数 <= 2（无死循环）", String(fHang.state.calls));
  ok(elapsed < 3000, "超时总耗时受控（<3s）", elapsed + "ms");

  section("C7. 网络错误 → 有限重试后降级");
  const fThrow = mockFetchThrow();
  const rNet = await summarizeWithDeepSeek({ ...base, apiKey: "k", fetchFn: fThrow });
  ok(!rNet.ok && rNet.reason === "network_error", "网络错误返回 network_error", rNet.reason);
  eq(fThrow.state.calls, 2, "网络错误重试 1 次后放弃");

  section("C8. 非法 JSON → 0 重试，解析失败");
  const fBad = mockFetchRaw("这不是 JSON，模型跑飞了");
  const rBad = await summarizeWithDeepSeek({ ...base, apiKey: "k", fetchFn: fBad });
  ok(!rBad.ok && rBad.reason === "json_parse_error", "非法 JSON 返回 json_parse_error", rBad.reason);
  eq(fBad.state.calls, 1, "非法 JSON 不重试");

  section("C9. Key 绝不泄露");
  const secret = "FAKE_SECRET_KEY_abcdefghijklmnop";
  const leakFetch = mockFetchStatus(401);
  const rLeak = await summarizeWithDeepSeek({ ...base, apiKey: secret, fetchFn: leakFetch });
  const serialized = JSON.stringify(rLeak);
  ok(!serialized.includes(secret), "返回对象不含明文 Key");
  ok(!serialized.includes("abcdefghijklmnop"), "返回对象不含 Key 片段");

  section("C10. 合法响应 → 解析出 claims");
  const okFetch = mockFetchJson({ claims: [{ text: "宿舍是四人间", refs: [0] }] });
  const rOk = await summarizeWithDeepSeek({ ...base, apiKey: "k", fetchFn: okFetch });
  ok(rOk.ok, "合法响应 ok=true", rOk.reason);
  eq(rOk.claims.length, 1, "解析出 1 条 claim");
  eq(rOk.claims[0].refs, [0], "refs 正确");

  section("C11. 越界 refs 在 summarizer 层即被清洗");
  const oobFetch = mockFetchJson({ claims: [{ text: "宿舍", refs: [0, 99, -1] }] });
  const rOob = await summarizeWithDeepSeek({ ...base, apiKey: "k", fetchFn: oobFetch });
  ok(rOob.ok, "整体仍 ok");
  eq(rOob.claims[0].refs, [0], "越界 refs 被清洗为 [0]");

  section("C12. 端到端降级：LLM 失败 → 规则摘录");
  const e2eFetch = mockFetchStatus(500);
  const card = await buildSchoolCard({
    school: "测试大学",
    rawPosts: [
      { ContentID: "1", Title: "宿舍是四人间", ContentText: "测试大学宿舍是四人间，有空调和独立卫浴。晚上十一点熄灯。", Url: "u1", AuthorName: "甲", VoteUpCount: 10, CommentCount: 1, EditTime: 1790000000 },
      { ContentID: "2", Title: "宿舍条件", ContentText: "测试大学宿舍上床下桌，空间还可以，储物柜挺大。", Url: "u2", AuthorName: "乙", VoteUpCount: 8, CommentCount: 2, EditTime: 1791000000 },
      { ContentID: "3", Title: "宿舍住宿", ContentText: "测试大学宿舍有独立卫浴，热水供应稳定。", Url: "u3", AuthorName: "丙", VoteUpCount: 6, CommentCount: 3, EditTime: 1792000000 },
    ],
    llmConfig: { apiKey: "k", fetchFn: e2eFetch },
  });
  const dorm = card.dimensions.dorm;
  ok(dorm.sufficient, "维度样本充足");
  eq(dorm.mode, "fallback_rule", "端到端降级为 fallback_rule");
  eq(dorm.notice, "以下为原文摘录，未经 AI 归纳", "端到端降级提示正确");
  ok(dorm.claims.length > 0, "降级仍有原文摘录");
  ok(
    dorm.claims.every((c) => c.citations[0].url && c.citations[0].author),
    "降级结论带完整回链"
  );
}

/* ------------------------------------------------------------ D. 样本不足 */

async function testInsufficient() {
  suite("D. 维度 <3 条：sufficient=false 且不触发 LLM");

  const posts = [
    normalizePost({ ContentID: "1", Title: "宿舍", ContentText: "宿舍是四人间有空调", Url: "u1", VoteUpCount: 10, CommentCount: 1, EditTime: 1790000000 }),
    normalizePost({ ContentID: "2", Title: "宿舍", ContentText: "宿舍上床下桌", Url: "u2", VoteUpCount: 8, CommentCount: 2, EditTime: 1791000000 }),
  ];
  const fetchSpy = mockFetchJson({ claims: [{ text: "宿舍", refs: [0] }] });

  const card = await buildSchoolCard({
    school: "样本不足大学",
    rawPosts: posts,
    llmConfig: { apiKey: "k", fetchFn: fetchSpy },
  });

  const dorm = card.dimensions.dorm;
  eq(dorm.sufficient, false, "dorm sufficient=false");
  eq(dorm.mode, "insufficient", "dorm mode=insufficient");
  eq(dorm.claims, [], "dorm claims 为空");
  eq(dorm.insufficientNote, "数据不足", "insufficientNote 正确");
  eq(fetchSpy.state.calls, 0, "样本不足时 LLM 零调用");

  // 其他维度无帖
  for (const k of ["food", "career", "study", "city"]) {
    eq(card.dimensions[k].sufficient, false, `${k} sufficient=false`);
  }
  ok(card.sufficientDimensions === 0, "无充足维度");

  section("D2. 真实数据：芜湖职业技术学院冷门校也不崩");
  const realPosts = loadSchoolPosts("芜湖职业技术学院");
  const realCard = await buildSchoolCard({
    school: "芜湖职业技术学院",
    rawPosts: realPosts,
    llmConfig: { apiKey: "", fetchFn: mockFetchJson({ claims: [] }) },
  });
  ok(realCard.totalPosts > 0, "冷门校有真实帖子");
  for (const k of DIMENSION_KEYS) {
    const d = realCard.dimensions[k];
    ok(typeof d.sufficient === "boolean", `冷门校维度 ${k} 有明确 sufficient`);
    if (!d.sufficient) eq(d.mode, "insufficient", `冷门校维度 ${k} 不足时 mode 正确`);
  }
}

/* ------------------------------------------------------------ E. 导师卡 */

function testMentor() {
  suite("E. 导师口碑卡");

  const raw = [
    {
      ContentID: "m1",
      Title: "张老师人很好",
      ContentText: "测试大学张老师非常负责，耐心指导，人品好，强烈推荐。",
      Url: "https://zhihu.com/a/1",
      AuthorName: "学生A",
      VoteUpCount: 50,
      CommentCount: 6,
      EditTime: 1790000000,
      CommentInfoList: [{ Content: "确实神仙导师" }],
    },
    {
      ContentID: "m2",
      Title: "避雷张老师",
      ContentText: "测试大学张老师压榨学生，延毕严重，千万别选，快跑。",
      Url: "https://zhihu.com/a/2",
      AuthorName: "学生B",
      VoteUpCount: 80,
      CommentCount: 9,
      EditTime: 1791000000,
    },
    {
      ContentID: "m3",
      Title: "张老师学术很强",
      ContentText: "测试大学张老师学术强，尊重学生，平易近人，带得好。",
      Url: "https://zhihu.com/a/3",
      AuthorName: "学生C",
      VoteUpCount: 30,
      CommentCount: 2,
      EditTime: 1792000000,
    },
    {
      ContentID: "m4",
      Title: "选课建议",
      ContentText: "这门课作业不多，考试开卷。",
      Url: "https://zhihu.com/a/4",
      AuthorName: "学生D",
      VoteUpCount: 20,
      CommentCount: 1,
      EditTime: 1793000000,
    },
  ];

  const res = aggregateMentor({ school: "测试大学", mentor: "张老师", rawPosts: raw });

  eq(res.note, "口碑推荐，非全面评价", "固定 note 正确");
  eq(res.disclaimer, "仅收录公开正面讨论，未收录不代表负面", "固定 disclaimer 正确");
  ok(res.count === 2, "正面帖保留 2 条", "实际 " + res.count);
  const urls = res.items.map((x) => x.url);
  ok(urls.includes("https://zhihu.com/a/1"), "正面帖 m1 保留");
  ok(urls.includes("https://zhihu.com/a/3"), "正面帖 m3 保留");
  ok(!urls.includes("https://zhihu.com/a/2"), "含「避雷/压榨/延毕」的 m2 被剔除");
  ok(!urls.includes("https://zhihu.com/a/4"), "与导师无关的 m4 被剔除");

  section("E2. 无任何分数/星级/排名字段");
  const forbidden = ["score", "rating", "rank", "star", "level", "grade", "评分", "星级", "排名"];
  for (const item of res.items) {
    for (const f of forbidden) {
      ok(!(f in item), `item 不含字段 ${f}`);
    }
  }
  for (const f of forbidden) ok(!(f in res), `结果对象不含字段 ${f}`);

  section("E3. 每条带原文 url / author / 元数据");
  ok(res.items.every((x) => x.url && x.author), "每条带 url 与 author");
  ok(res.items.every((x) => typeof x.voteUp === "number" && typeof x.commentCount === "number"), "带 voteUp/commentCount");
  ok(res.items.every((x) => Array.isArray(x.featuredComments)), "带 featuredComments 数组");

  section("E4. 精选评论透传");
  const m1 = res.items.find((x) => x.url.endsWith("/1"));
  eq(m1.featuredComments.length, 1, "m1 精选评论透传");
  eq(m1.commentNote, "平台精选，非按赞排序", "m1 评论标注正确");

  section("E5. 「不push」不被误判为负向");
  const noPush = aggregateMentor({
    school: "测试大学",
    mentor: "李老师",
    rawPosts: [
      {
        ContentID: "n1",
        Title: "李老师",
        ContentText: "测试大学李老师不push，很尊重学生，推荐。",
        Url: "https://zhihu.com/a/n1",
        AuthorName: "学生E",
        VoteUpCount: 10,
        CommentCount: 1,
        EditTime: 1790000000,
      },
    ],
  });
  ok(noPush.count === 1, "「不push」不被误判为负向", "实际 " + noPush.count);
}

/* ------------------------------------------------------------ F. 两校对比 */

async function testCompare() {
  suite("F. 两校对比卡");

  const cardA = await buildSchoolCard({
    school: "甲大学",
    rawPosts: [
      { ContentID: "a1", Title: "宿舍", ContentText: "甲大学宿舍四人间有空调", Url: "a1", AuthorName: "A", VoteUpCount: 10, CommentCount: 1, EditTime: 1790000000 },
      { ContentID: "a2", Title: "宿舍", ContentText: "甲大学宿舍上床下桌", Url: "a2", AuthorName: "B", VoteUpCount: 8, CommentCount: 2, EditTime: 1791000000 },
      { ContentID: "a3", Title: "宿舍", ContentText: "甲大学宿舍有独立卫浴", Url: "a3", AuthorName: "C", VoteUpCount: 6, CommentCount: 3, EditTime: 1792000000 },
    ],
    llmConfig: { apiKey: "" },
  });
  const cardB = await buildSchoolCard({
    school: "乙大学",
    rawPosts: [
      { ContentID: "b1", Title: "宿舍", ContentText: "乙大学宿舍四人间有空调", Url: "b1", AuthorName: "A", VoteUpCount: 10, CommentCount: 1, EditTime: 1790000000 },
      { ContentID: "b2", Title: "宿舍", ContentText: "乙大学宿舍上床下桌", Url: "b2", AuthorName: "B", VoteUpCount: 8, CommentCount: 2, EditTime: 1791000000 },
      { ContentID: "b3", Title: "宿舍", ContentText: "乙大学宿舍有独立卫浴", Url: "b3", AuthorName: "C", VoteUpCount: 6, CommentCount: 3, EditTime: 1792000000 },
    ],
    llmConfig: { apiKey: "" },
  });

  const cmp = buildCompareCard({ cardA, cardB });
  eq(cmp.schoolA, "甲大学", "schoolA 正确");
  eq(cmp.schoolB, "乙大学", "schoolB 正确");
  eq(cmp.verdict, null, "不做谁赢判决（verdict=null）");
  eq(Object.keys(cmp.rows), DIMENSION_KEYS, "五维并排");

  const dormRow = cmp.rows.dorm;
  eq(dormRow.comparable, true, "双侧充足 → comparable=true");
  eq(dormRow.note, "", "可比时无提示");
  ok(dormRow.sideA && dormRow.sideB, "双侧数据都在");

  section("F2. 单侧样本不足 → comparable=false");
  const cardC = await buildSchoolCard({
    school: "丙大学",
    rawPosts: [
      { ContentID: "c1", Title: "宿舍", ContentText: "丙大学宿舍四人间", Url: "c1", AuthorName: "A", VoteUpCount: 5, CommentCount: 1, EditTime: 1790000000 },
    ],
    llmConfig: { apiKey: "" },
  });
  const cmp2 = buildCompareCard({ cardA, cardB: cardC });
  const dormRow2 = cmp2.rows.dorm;
  eq(dormRow2.comparable, false, "单侧不足 → comparable=false");
  eq(dormRow2.note, "样本不足，不做对比", "不足提示固定");
  eq(cmp2.rows.food.comparable, false, "双侧都无 food → 不可比");

  section("F3. 参数校验");
  let threw = false;
  try {
    buildCompareCard({ cardA });
  } catch (e) {
    threw = e instanceof TypeError;
  }
  ok(threw, "缺 cardB 抛 TypeError");
}

/* ------------------------------------------------------------ G. 安全与配置 */

function testSafetyAndConfig() {
  suite("G. 安全与配置自审");

  const here = dirname(fileURLToPath(import.meta.url));
  const coreDir = join(here, "..", "..", "worker", "src", "core");
  const files = readdirSync(coreDir).filter((f) => f.endsWith(".js"));

  section("G1. core/ 零 Node 专属依赖（可跑在 Cloudflare Workers）");
  const forbiddenModules = ["node:fs", "node:path", "node:sqlite", "require('fs')", "from 'fs'", "from \"fs\"", "node:crypto", "node:os", "node:child_process"];
  for (const f of files) {
    const src = readFileSync(join(coreDir, f), "utf8");
    for (const mod of forbiddenModules) {
      ok(!src.includes(mod), `${f} 未引入 ${mod}`);
    }
  }

  section("G2. core/ 无硬编码密钥");
  const secretPatterns = [/sk-[A-Za-z0-9]{16,}/, /api[_-]?key\s*[:=]\s*["'][A-Za-z0-9\-_]{16,}["']/i];
  for (const f of files) {
    const src = readFileSync(join(coreDir, f), "utf8");
    for (const re of secretPatterns) {
      ok(!re.test(src), `${f} 无硬编码密钥`);
    }
  }

  section("G3. 默认无 mock 假数据冒充真实数据");
  const indexSrc = readFileSync(join(coreDir, "index.js"), "utf8");
  ok(indexSrc.includes("apiKey: typeof llmConfig.apiKey"), "apiKey 只能外部注入，默认空");
  ok(!/apiKey\s*[:=]\s*["'][^"']+["']/.test(indexSrc.replace(/typeof llmConfig\.apiKey === "string" \? llmConfig\.apiKey : ""/, "")), "默认 apiKey 为空串");

  section("G4. 默认配置契约");
  const src = readFileSync(join(coreDir, "index.js"), "utf8");
  ok(src.includes("https://api.deepseek.com/chat/completions"), "默认 endpoint 为 DeepSeek 官方");
  ok(src.includes("deepseek-chat"), "默认 model 为 deepseek-chat");
  const sumSrc = readFileSync(join(coreDir, "summarizer.js"), "utf8");
  ok(sumSrc.includes("temperature: 0"), "temperature=0");
  ok(sumSrc.includes('response_format: { type: "json_object" }'), "启用 json_object");
  ok(sumSrc.includes("timeoutMs = 15000"), "默认超时 15s");

  section("G5. 文案合规：全仓库不出现「高赞评论」定性");
  // 该词只允许作为「禁用词」出现：verifier 的禁用词表 + summarizer 的 Prompt 禁令说明
  const verifierSrc = readFileSync(join(coreDir, "verifier.js"), "utf8");
  const summarizerSrc = readFileSync(join(coreDir, "summarizer.js"), "utf8");
  const totalOccurrences = files
    .map((f) => (readFileSync(join(coreDir, f), "utf8").match(/高赞评论/g) || []).length)
    .reduce((a, b) => a + b, 0);
  const bannedListCount = (verifierSrc.match(/高赞评论/g) || []).length; // 注释 1 + 禁用词表 1
  const promptBanCount = (summarizerSrc.match(/高赞评论/g) || []).length; // Prompt 禁令 1
  eq(totalOccurrences, bannedListCount + promptBanCount, "「高赞评论」只出现在禁用词表与 Prompt 禁令中");
  ok(!/commentNote\s*[:=]\s*["'][^"']*高赞评论/.test(verifierSrc + summarizerSrc), "commentNote 绝不被赋值为「高赞评论」");

  section("G6. 五维关键词与任务书一致");
  for (const [k, words] of Object.entries({
    dorm: "宿舍",
    food: "食堂",
    career: "就业",
    study: "学习",
    city: "城市",
  })) {
    ok(DIMENSIONS[k].keywords.some((w) => w.includes(words)), `维度 ${k} 含核心关键词「${words}」`);
  }
}

/* ------------------------------------------------------------ 主流程 */

async function main() {
  console.log("择校口碑站 · 核心模块自测（代码-DeepSeekFlash 赛马实现）");
  console.log("Node " + process.version + " · 零外部依赖 · 只读本地缓存 · 无真实网络调用\n");

  try {
    await testRealData();
    testAntiFabrication();
    await testLlmDegrade();
    await testInsufficient();
    testMentor();
    await testCompare();
    testSafetyAndConfig();
  } catch (e) {
    failed++;
    failures.push("[FATAL] " + (e && e.stack ? e.stack : String(e)));
    console.log("\n!! 未捕获异常: " + (e && e.stack ? e.stack : e));
  } finally {
    closeDb();
  }

  console.log("\n" + "=".repeat(56));
  console.log(`总用例: ${passed + failed}  |  通过: ${passed}  |  失败: ${failed}`);
  if (failed > 0) {
    console.log("\n失败明细:");
    for (const f of failures) console.log("  ✗ " + f);
    process.exitCode = 1;
  } else {
    console.log("全部通过 ✅");
  }
  console.log("=".repeat(56));
}

main();
