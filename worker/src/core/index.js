/**
 * index.js —— 统一导出 + 高层入口
 *
 * 高层入口：
 *   buildSchoolCard({ school, rawPosts, nowSec, llmConfig })
 *     → 异步，返回完整 5 维 SchoolCard（每维：聚合 + 归纳 + 校验 + 回链）
 *   buildCompareCard({ cardA, cardB })
 *     → 两校 5 维并排；任一侧 insufficient 时该维 comparable=false，不做谁赢判决
 */

import {
  DIMENSIONS,
  DIMENSION_KEYS,
  MIN_POSTS_PER_DIMENSION,
  normalizePost,
  normalizeAndDedupe,
  classifyAndAggregateSchool,
  classifyTimeLayer,
  comparePosts,
} from "./classifier.js";
import { summarizeWithDeepSeek } from "./summarizer.js";
import {
  verifyAndFinalizeSummary,
  dedupeClaimsAcrossDimensions,
  buildFallbackClaims,
  NOTICE_FALLBACK,
} from "./verifier.js";
import { normForCompare } from "./text.js";
import { aggregateMentor } from "./mentor.js";
import { filterBySchoolRelevance, filterWithFallback, schoolAliases } from "./relevance.js";

export {
  DIMENSIONS,
  DIMENSION_KEYS,
  MIN_POSTS_PER_DIMENSION,
  normalizePost,
  normalizeAndDedupe,
  classifyAndAggregateSchool,
  classifyTimeLayer,
  comparePosts,
  summarizeWithDeepSeek,
  verifyAndFinalizeSummary,
  aggregateMentor,
  filterBySchoolRelevance,
  filterWithFallback,
  schoolAliases,
};
export { verifyClaim, buildFallbackClaims, firstSentence, pickRelevantSentence } from "./verifier.js";
export {
  dimensionScores,
  claimBelongsToDimension,
  dedupeCitations,
  dedupeClaimsAcrossDimensions,
  MAX_CLAIMS_PER_DIMENSION,
} from "./verifier.js";
export { canonicalUrl } from "./classifier.js";
export { findOtherSchools, hasOtherSchool, splitSentences } from "./relevance.js";
export { mentionsSchool, isMultiSchoolRoundup, extractSchoolSentences } from "./relevance.js";
export { aliasHits, matchesSchoolAlias } from "./relevance.js";
export * as text from "./text.js";

/**
 * 单维归纳：样本够 → 调 LLM → 校验 → 降级；样本不够 → 直接 insufficient，不碰网络。
 */
async function summarizeDimension({ school, key, dim, llmConfig }) {
  const base = {
    key,
    label: dim.label,
    count: dim.count,
    sufficient: dim.sufficient,
    insufficientNote: dim.insufficientNote,
    timeLayers: dim.timeLayers,
    timeBasis: dim.timeBasis,
    zeroVoteCount: dim.zeroVoteCount,
    featuredCommentPosts: dim.featuredCommentPosts,
    // 只把前 N 条送模型，控制 token；排序已保证高赞在前
    posts: dim.posts.slice(0, llmConfig.maxPostsPerDimension),
    totalPosts: dim.posts.length,
  };

  // 样本不足：不调 AI（任务书硬要求）
  if (!dim.sufficient) {
    const r = verifyAndFinalizeSummary({ claims: [], posts: dim.posts, llmMeta: { ok: false, reason: "insufficient_data" } });
    return {
      ...base,
      mode: r.mode,
      degraded: r.degraded,
      notice: r.notice,
      claims: [],
      stats: r.stats,
    };
  }

  const llmPosts = base.posts;
  let llmRes;
  if (!llmConfig.apiKey) {
    llmRes = { ok: false, reason: "no_api_key", claims: [], attempts: 0, model: llmConfig.model };
  } else {
    llmRes = await summarizeWithDeepSeek({
      school,
      dimensionKey: key,
      dimensionLabel: dim.label,
      posts: llmPosts,
      apiKey: llmConfig.apiKey,
      endpoint: llmConfig.endpoint,
      model: llmConfig.model,
      fetchFn: llmConfig.fetchFn,
      timeoutMs: llmConfig.timeoutMs,
    });
  }

  const final = verifyAndFinalizeSummary({
    claims: llmRes.claims || [],
    posts: llmPosts,
    llmMeta: llmRes,
    keywords: DIMENSIONS[key] ? DIMENSIONS[key].keywords : [],
    dimensionKey: key,
    school,
  });
  return {
    ...base,
    mode: final.mode,
    degraded: final.degraded,
    notice: final.notice,
    claims: final.claims,
    stats: final.stats,
    llm: final.llm,
  };
}

/** 汇总配置默认值（无 mock、无假数据；apiKey 只能外部注入） */
export function resolveLlmConfig(llmConfig = {}) {
  return {
    apiKey: typeof llmConfig.apiKey === "string" ? llmConfig.apiKey : "",
    endpoint: llmConfig.endpoint || "https://api.deepseek.com/chat/completions",
    model: llmConfig.model || "deepseek-chat",
    fetchFn: llmConfig.fetchFn || (typeof fetch !== "undefined" ? fetch : null),
    timeoutMs: Number.isFinite(llmConfig.timeoutMs) ? llmConfig.timeoutMs : 15000,
    maxPostsPerDimension: Number.isFinite(llmConfig.maxPostsPerDimension) ? llmConfig.maxPostsPerDimension : 8,
  };
}

/**
 * 构建完整学校口碑卡（5 维）。
 */
export async function buildSchoolCard({ school, rawPosts, nowSec = Math.floor(Date.now() / 1000), llmConfig } = {}) {
  const cfg = resolveLlmConfig(llmConfig);
  // 跨校串扰过滤：多校盘点帖只保留与所查学校相关的段落，完全无关的帖子整条剔除
  const relevance = filterBySchoolRelevance(normalizeAndDedupe(rawPosts), school);
  const agg = classifyAndAggregateSchool({ school, rawPosts: relevance.kept, nowSec });

  const dimensions = {};
  for (const key of DIMENSION_KEYS) {
    dimensions[key] = await summarizeDimension({ school, key, dim: agg.dimensions[key], llmConfig: cfg });
  }
  const crossDimRemoved = finalizeAcrossDimensions(dimensions);

  const sufficientDims = DIMENSION_KEYS.filter((k) => dimensions[k].sufficient);

  return {
    school: agg.school,
    generatedAt: agg.generatedAt,
    dimensionOrder: DIMENSION_KEYS.slice(),
    dimensions,
    totalPosts: agg.allPosts.length,
    sufficientDimensions: sufficientDims.length,
    meta: {
      minPostsPerDimension: MIN_POSTS_PER_DIMENSION,
      llmConfigured: !!cfg.apiKey,
      model: cfg.model,
      timeBasis: "按最后编辑时间分层",
      sortRule: "voteUp 降序 → commentCount 降序 → editTime 降序",
      relevance: {
        aliases: schoolAliases(school),
        dropped: relevance.dropped.length,
        trimmed: relevance.trimmed,
        titleOnly: relevance.titleOnly,
      },
      crossDimensionDuplicatesRemoved: crossDimRemoved,
    },
  };
}

/**
 * 跨维度收尾：同一条结论只归一个最相关维度；
 * 某维度因此一条不剩时，重新生成不与其他维度重复的「规则原文摘录」。
 * @returns {number} 被移除的重复结论条数
 */
function finalizeAcrossDimensions(dimensions) {
  const removed = dedupeClaimsAcrossDimensions(dimensions);
  const used = new Set();
  for (const k of DIMENSION_KEYS) {
    for (const c of dimensions[k].claims || []) used.add(normForCompare(c.text));
  }
  for (const k of DIMENSION_KEYS) {
    const d = dimensions[k];
    if (!d.sufficient || (d.claims || []).length > 0) continue;
    const fb = buildFallbackClaims(d.posts || [], 3, DIMENSIONS[k].keywords, used);
    d.claims = fb;
    d.mode = "fallback_rule";
    d.degraded = "llm";
    d.notice = NOTICE_FALLBACK;
    for (const c of fb) used.add(normForCompare(c.text));
  }
  return removed;
}

/**
 * 两校对比卡：5 维并排，不做「谁赢」判决。
 * 任一侧 insufficient → comparable=false，note="样本不足，不做对比"。
 */
export function buildCompareCard({ cardA, cardB } = {}) {
  if (!cardA || !cardB) {
    throw new TypeError("buildCompareCard 需要 cardA 与 cardB");
  }
  const rows = {};
  for (const key of DIMENSION_KEYS) {
    const a = cardA.dimensions ? cardA.dimensions[key] : null;
    const b = cardB.dimensions ? cardB.dimensions[key] : null;
    const label = (a && a.label) || (b && b.label) || (DIMENSIONS[key] && DIMENSIONS[key].label) || key;
    const comparable = !!(a && b && a.sufficient && b.sufficient);
    rows[key] = {
      key,
      label,
      comparable,
      note: comparable ? "" : "样本不足，不做对比",
      sideA: a ? pickSide(a) : null,
      sideB: b ? pickSide(b) : null,
    };
  }
  return {
    schoolA: cardA.school || "",
    schoolB: cardB.school || "",
    dimensionOrder: DIMENSION_KEYS.slice(),
    rows,
    // 明确：本站只并排陈列，不输出优劣结论
    verdict: null,
    note: "本站仅并排展示两校公开口碑，不评判优劣、不排名。",
  };
}

function pickSide(dim) {
  return {
    school: undefined,
    count: dim.count,
    sufficient: dim.sufficient,
    mode: dim.mode,
    notice: dim.notice || "",
    claims: (dim.claims || []).map((c) => ({ text: c.text, citations: c.citations || [] })),
  };
}
