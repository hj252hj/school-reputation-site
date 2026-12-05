// core/verifier.js —— 防编造回链校验与自动降级（纯 ESM，零 Node 依赖）

import { byHeat } from "./classifier.js";

// 违规定性表述：命中即整条丢弃
export const FORBIDDEN_PHRASES = ["高赞评论", "综合评分", "排名第", "综合得分", "总排名"];

// 关键数量词：必须能在所引原帖中找到同样表述
const QUANTITY_WORDS = /(?:数以[千百万]计|成千上万|上千|上万|数百|数千|数万|几十|上百|过半|近半)/g;
const ARABIC_NUM = /(\d+(?:\.\d+)?)(%?)/g;

export function normalizeForMatch(value) {
  return String(value ?? "")
    .replace(/<[^>]*>/g, "")            // 剥离 <em> 等 HTML 标签
    .replace(/&[a-z]+;/gi, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")   // 去掉全部标点与空白
    .toLowerCase();
}

function sourceTextOf(post) {
  return normalizeForMatch((post.title || "") + (post.plainExcerpt || ""));
}

// 最长公共子串长度（双滚动数组 DP）
export function longestCommonSubstringLen(a, b) {
  if (!a || !b) return 0;
  let prev = new Int32Array(b.length + 1);
  let curr = new Int32Array(b.length + 1);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        curr[j] = prev[j - 1] + 1;
        if (curr[j] > best) best = curr[j];
      } else {
        curr[j] = 0;
      }
    }
    [prev, curr] = [curr, prev];
    curr.fill(0);
  }
  return best;
}

// claim 的 n-gram 在任一来源串中的命中率
function ngramHitRate(claimNorm, sources, n) {
  if (claimNorm.length < n) return 0;
  let total = 0;
  let hits = 0;
  for (let i = 0; i + n <= claimNorm.length; i++) {
    const gram = claimNorm.slice(i, i + n);
    total++;
    if (sources.some((s) => s.includes(gram))) hits++;
  }
  return total ? hits / total : 0;
}

// 字面依据校验：必须存在实质性文本依据（关键中文片段 / 多组连续字词命中）
export function hasTextualGrounding(claimNorm, sources) {
  if (!claimNorm) return false;
  if (claimNorm.length < 4) return sources.some((s) => s.includes(claimNorm));
  const lcs = Math.max(0, ...sources.map((s) => longestCommonSubstringLen(claimNorm, s)));
  if (lcs >= 6) return true;
  return ngramHitRate(claimNorm, sources, 4) >= 0.5;
}

// 数字一致性校验：claim 中的数字/数量词必须可追溯到所引原帖文本或 voteUp/commentCount/年份
export function numbersTraceable(claimText, refPosts) {
  const texts = refPosts.map((p) => (p.title || "") + (p.plainExcerpt || ""));
  for (const m of claimText.matchAll(ARABIC_NUM)) {
    const digits = m[1];
    const withPct = m[0];
    const ok = refPosts.some((p, i) => {
      if (m[2] === "%") return texts[i].includes(withPct);
      if (texts[i].includes(digits)) return true;
      if (String(p.voteUp) === digits || String(p.commentCount) === digits) return true;
      if (p.editTime) {
        const year = String(new Date(p.editTime * 1000).getUTCFullYear());
        if (digits === year) return true;
      }
      return false;
    });
    if (!ok) return false;
  }
  for (const m of claimText.matchAll(QUANTITY_WORDS)) {
    const word = m[0];
    if (!texts.some((t) => t.includes(word))) return false;
  }
  return true;
}

function citationOf(post) {
  return {
    id: post.id,
    title: post.title,
    url: post.url,
    author: post.author,
    editTime: post.editTime,
    voteUp: post.voteUp,
    commentCount: post.commentCount,
  };
}

// 校验单条 claim；通过返回 { text, refs, citations }，否则返回 { rejected: reason }
export function verifyClaim(claim, posts) {
  const text = typeof claim?.text === "string" ? claim.text.trim() : "";
  if (!text) return { rejected: "empty_text" };
  if (FORBIDDEN_PHRASES.some((w) => text.includes(w))) return { rejected: "forbidden_phrase" };

  const refs = Array.isArray(claim.refs) ? claim.refs : [];
  const validRefs = [];
  for (const r of refs) {
    const idx = Number(r);
    if (!Number.isInteger(idx) || idx < 0 || idx >= posts.length) return { rejected: "ref_out_of_range" };
    const post = posts[idx];
    if (!post || !post.url) return { rejected: "ref_url_missing" };
    if (!validRefs.includes(idx)) validRefs.push(idx);
  }
  if (validRefs.length === 0) return { rejected: "no_refs" };

  const refPosts = validRefs.map((i) => posts[i]);
  const sources = refPosts.map(sourceTextOf);
  if (!hasTextualGrounding(normalizeForMatch(text), sources)) return { rejected: "no_grounding" };
  if (!numbersTraceable(text, refPosts)) return { rejected: "number_not_traceable" };

  return { text, refs: validRefs, citations: refPosts.map(citationOf) };
}

function firstSentence(text) {
  const clean = String(text || "").trim();
  if (!clean) return "";
  const cut = clean.split(/(?:。|！|!|？|\?|；|;|\n)/)[0].trim();
  const sentence = cut || clean;
  return sentence.length > 120 ? sentence.slice(0, 120) + "…" : sentence;
}

// 规则降级：Top 3 原帖 plainExcerpt 首句摘录，逐条绑定原帖 url 与 author
function ruleFallback(posts) {
  const top = [...posts].sort(byHeat).slice(0, 3);
  const claims = [];
  for (const post of top) {
    const sentence = firstSentence(post.plainExcerpt) || firstSentence(post.title);
    if (!sentence) continue;
    const idx = posts.indexOf(post);
    claims.push({ text: sentence, refs: [idx], citations: [citationOf(post)] });
  }
  return {
    sufficient: true,
    mode: "fallback_rule",
    degraded: "llm",
    claims,
    notice: "以下为原文摘录，未经 AI 归纳",
  };
}

export function verifyAndFinalizeSummary({ claims, posts, llmMeta = {} }) {
  const list = Array.isArray(posts) ? posts : [];
  if (list.length < 3) {
    return {
      sufficient: false,
      mode: "insufficient",
      claims: [],
      notice: "样本少于 3 条，数据不足，不做归纳",
      meta: llmMeta,
    };
  }
  const accepted = [];
  const rejected = [];
  const seenTexts = new Set();
  for (const claim of Array.isArray(claims) ? claims : []) {
    const result = verifyClaim(claim, list);
    if (result.rejected) {
      rejected.push({ text: typeof claim?.text === "string" ? claim.text : "", reason: result.rejected });
      continue;
    }
    const dedupeKey = normalizeForMatch(result.text);
    if (seenTexts.has(dedupeKey)) continue;
    seenTexts.add(dedupeKey);
    accepted.push(result);
  }
  if (accepted.length > 0) {
    return { sufficient: true, mode: "llm", degraded: null, claims: accepted, rejected, notice: null, meta: llmMeta };
  }
  return { ...ruleFallback(list), rejected, meta: llmMeta };
}
