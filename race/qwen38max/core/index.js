// core/index.js —— 统一导出与高层入口（纯 ESM，零 Node 依赖）

import { DIMENSIONS, normalizePost, classifyAndAggregateSchool } from "./classifier.js";
import { summarizeWithDeepSeek } from "./summarizer.js";
import { verifyAndFinalizeSummary } from "./verifier.js";
import { aggregateMentor } from "./mentor.js";

export { DIMENSIONS, DIMENSION_KEYWORDS, normalizePost, classifyAndAggregateSchool, stripHtml, tierOf, byHeat } from "./classifier.js";
export { summarizeWithDeepSeek } from "./summarizer.js";
export { verifyAndFinalizeSummary, verifyClaim, FORBIDDEN_PHRASES, normalizeForMatch } from "./verifier.js";
export { aggregateMentor } from "./mentor.js";

// 单维归纳：数据不足直接跳过；否则尝试 LLM，再经防编造校验与降级。
async function summarizeDimension({ school, dim, llmConfig = {}, nowSec }) {
  if (!dim.sufficient) {
    return {
      key: dim.key,
      label: dim.label,
      sufficient: false,
      insufficientNote: dim.insufficientNote || "数据不足",
      mode: "insufficient",
      claims: [],
      notice: "样本少于 3 条，数据不足，不做归纳",
      posts: dim.posts,
      tierCounts: dim.tierCounts,
    };
  }
  const llmResult = await summarizeWithDeepSeek({
    school,
    dimensionKey: dim.key,
    dimensionLabel: dim.label,
    posts: dim.posts,
    apiKey: llmConfig.apiKey,
    endpoint: llmConfig.endpoint,
    model: llmConfig.model,
    fetchFn: llmConfig.fetchFn,
    timeoutMs: llmConfig.timeoutMs,
  });
  const finalized = verifyAndFinalizeSummary({
    claims: llmResult.ok ? llmResult.claims : [],
    posts: dim.posts,
    llmMeta: llmResult.meta || {},
  });
  return {
    key: dim.key,
    label: dim.label,
    sufficient: true,
    posts: dim.posts,
    tierCounts: dim.tierCounts,
    ...finalized,
  };
}

// 完整 5 维 SchoolCard。llmConfig 缺省（无 apiKey）时全部维度走规则降级，不产生网络调用。
export async function buildSchoolCard({ school, rawPosts, nowSec = Math.floor(Date.now() / 1000), llmConfig = {} }) {
  const aggregate = classifyAndAggregateSchool({ school, rawPosts, nowSec });
  const dimensions = [];
  for (const dim of DIMENSIONS) {
    dimensions.push(await summarizeDimension({ school, dim: aggregate.dimensions[dim.key], llmConfig, nowSec }));
  }
  return {
    school,
    nowSec,
    totalUniquePosts: aggregate.totalUniquePosts,
    dimensions,
  };
}

// 两校 5 维并排对比：不做「谁赢」判决；任一侧样本不足则该维度不做对比。
export function buildCompareCard({ cardA, cardB }) {
  const rows = [];
  for (const dim of DIMENSIONS) {
    const a = (cardA?.dimensions || []).find((d) => d.key === dim.key);
    const b = (cardB?.dimensions || []).find((d) => d.key === dim.key);
    const comparable = Boolean(a && b && a.sufficient !== false && b.sufficient !== false);
    rows.push({
      key: dim.key,
      label: dim.label,
      comparable,
      ...(comparable ? {} : { note: "样本不足，不做对比" }),
      a: a ? { sufficient: a.sufficient, mode: a.mode, claims: a.claims, notice: a.notice } : null,
      b: b ? { sufficient: b.sufficient, mode: b.mode, claims: b.claims, notice: b.notice } : null,
    });
  }
  return {
    schoolA: cardA?.school ?? null,
    schoolB: cardB?.school ?? null,
    rows,
    verdict: null,
  };
}
