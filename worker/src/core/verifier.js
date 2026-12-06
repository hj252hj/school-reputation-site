/**
 * verifier.js —— 防编造回链校验 + 自动降级
 *
 * 这是本站可信度的核心。每条 LLM 结论必须通过四道闸门才允许展示：
 *   闸 1  引用完整性：refs 非空、索引在界内、映射到的 url 必须真实存在于本批 posts；
 *   闸 2  字面依据：claim 的每个分句都要在引用原帖（title + plainExcerpt）里找到
 *                     实质性文字依据（长公共子串 / 2-gram 覆盖率），拦住「听着合理但原文没说」；
 *   闸 3  数字一致性：claim 里的阿拉伯数字与中文数量词，必须能追溯到引用原帖正文、
 *                     或该帖的 voteUp / commentCount / 编辑年份；编造数字直接毙；
 *   闸 4  合规词：禁止「高赞评论」「综合评分」「排名第」等违规定性表述。
 *
 * 全部被拦下（或 LLM 不可用）且样本 >= 3 时，自动降级为「规则原文摘录」：
 * Top 3 原帖的 plainExcerpt 首句，逐条绑定原文 url 与 author，明确标注未经 AI 归纳。
 */

import {
  normForCompare,
  longestCommonSubstring,
  ngramCoverage,
  countSharedNgrams,
  extractArabicNumbers,
  extractChineseNumbers,
} from "./text.js";
import { DIMENSIONS, canonicalUrl } from "./classifier.js";
import { schoolAliases, findOtherSchools } from "./relevance.js";

export const MIN_POSTS_FOR_SUMMARY = 3;
/** 单个维度最多展示的结论条数（防止某个维度被大量结论淹没） */
export const MAX_CLAIMS_PER_DIMENSION = 8;
/** 结论过少时的目标条数：样本足够时尽量从原文提炼到该数量，仍受防编造闸门约束 */
export const TARGET_CLAIMS_PER_DIMENSION = 3;
/** 语义近似去重：归一化后共享 12 字以上连续片段即视为同一句的改写 */
const NEAR_DUP_MIN_LCS = 10;

/**
 * 语义近似去重键：在 normForCompare 基础上再归一化常见动词/语气词，
 * 让「清华食堂真的很好吃」与「清华食堂真的很好吃呀」被识别为同一句。
 */
function nearDupKey(text) {
  return normForCompare(text)
    .replace(/[呀呢吧啊哦啦呗嘛咯]/g, "");
}

/**
 * 判断两条结论是否语义近似重复：
 * 完全相同归一化串，或归一化后一方包含另一方且较短者足够长，
 * 或用最长公共子串占比衡量轻微改写。
 */
function isNearDuplicate(a, b) {
  const ka = nearDupKey(a);
  const kb = nearDupKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  if (ka.length >= 8 && kb.length >= 8 && (ka.includes(kb) || kb.includes(ka))) return true;
  return longestCommonSubstring(ka, kb) >= NEAR_DUP_MIN_LCS;
}

/** 一段文本在各维度上命中的「不同关键词」个数 */
export function dimensionScores(text) {
  const s = String(text || "");
  const out = {};
  for (const [key, def] of Object.entries(DIMENSIONS)) {
    out[key] = def.keywords.filter((kw) => s.includes(kw)).length;
  }
  return out;
}

/**
 * 维度相关性闸门：结论必须直接属于所在维度。
 *   - 在本维度至少命中 1 个关键词；
 *   - 本维度的命中数不得低于任何其他维度（避免把食堂/宿舍结论塞进城市生活）。
 */
export function claimBelongsToDimension(text, dimensionKey) {
  if (!dimensionKey || !DIMENSIONS[dimensionKey]) return true;
  const scores = dimensionScores(text);
  const own = scores[dimensionKey] || 0;
  if (own < 1) return false;
  for (const [k, v] of Object.entries(scores)) {
    if (k !== dimensionKey && v > own) return false;
  }
  return true;
}

/** 引用去重：按规范化 url（忽略 utm 等查询串），其次按 作者+标题 */
export function dedupeCitations(citations) {
  const seen = new Set();
  const out = [];
  for (const c of Array.isArray(citations) ? citations : []) {
    if (!c) continue;
    const k1 = canonicalUrl(c.url);
    const k2 = (c.author || "") + "|" + (c.title || "");
    if ((k1 && seen.has(k1)) || seen.has(k2)) continue;
    if (k1) seen.add(k1);
    seen.add(k2);
    out.push(c);
  }
  return out;
}

/**
 * 跨维度结论去重：同一条结论（逐字相同）只归入「最相关」的一个维度，
 * 并列时归入靠前的维度。就地修改 dimensions[*].claims，返回被移除的数量。
 * @param {Record<string, {claims: object[]}>} dimensions 以 core 维度键为 key
 */
export function dedupeClaimsAcrossDimensions(dimensions) {
  const best = new Map();
  for (const key of Object.keys(dimensions)) {
    for (const c of dimensions[key].claims || []) {
      const nk = normForCompare(c.text);
      const score = (dimensionScores(c.text)[key]) || 0;
      if (!best.has(nk) || score > best.get(nk).score) best.set(nk, { key, score });
    }
  }
  let removed = 0;
  for (const key of Object.keys(dimensions)) {
    const before = (dimensions[key].claims || []).length;
    dimensions[key].claims = (dimensions[key].claims || []).filter(
      (c) => best.get(normForCompare(c.text)).key === key
    );
    removed += before - dimensions[key].claims.length;
  }
  return removed;
}

/** 违规定性词（出现即整条结论丢弃） */
export const BANNED_PHRASES = Object.freeze([
  "高赞评论",
  "高赞",
  "综合评分",
  "评分",
  "打分",
  "星级",
  "五星",
  "排名",
  "位列第",
  "第一名",
  "排行",
  "最强",
  "最优",
  "最差",
  "最好",
]);

export const NOTICE_FALLBACK = "以下为原文摘录，未经 AI 归纳";
export const NOTICE_INSUFFICIENT = "样本少于 3 条，数据不足，不做归纳";

/** 结论分句切分（保留语义片段，去掉过短碎片） */
function splitClauses(text) {
  return String(text || "")
    .split(/[，。；！？、,;!?\n\r]+/)
    .map((s) => s.trim())
    .filter((s) => normForCompare(s).length >= 4);
}

/** 单条 claim 对单条引用帖的证据打分 */
function clauseEvidence(clauseNorm, sourceNorm) {
  const lcs = longestCommonSubstring(clauseNorm, sourceNorm);
  const cov2 = ngramCoverage(clauseNorm, sourceNorm, 2);
  const shared3 = countSharedNgrams(clauseNorm, sourceNorm, 3);
  return { lcs, cov2, shared3 };
}

/** 某个分句是否被该引用帖支撑 */
function isClauseCovered(clauseNorm, sourceNorm) {
  const { lcs, cov2, shared3 } = clauseEvidence(clauseNorm, sourceNorm);
  // 依据门槛：连续 6 字以上命中；或 2-gram 覆盖过半；或至少 2 组 3-gram 命中
  return lcs >= 6 || cov2 >= 0.5 || shared3 >= 2;
}

/** 收集一条 claim 允许出现的数字（来自引用帖正文与元数据） */
function allowedNumbersForRefs(refs, posts) {
  const allowed = new Set();
  const addNum = (v) => {
    const n = Number(v);
    if (Number.isFinite(n)) allowed.add(roundNum(n));
  };
  for (const idx of refs) {
    const p = posts[idx];
    if (!p) continue;
    const src = (p.title || "") + " " + (p.plainExcerpt || "");
    for (const s of extractArabicNumbers(src)) addNum(s);
    for (const c of extractChineseNumbers(src)) addNum(c.value);
    addNum(p.voteUp);
    addNum(p.commentCount);
    // 编辑年份
    if (p.editTime > 0) {
      const y = new Date(p.editTime * 1000).getUTCFullYear();
      if (y > 1900) addNum(y);
    }
  }
  return allowed;
}

function roundNum(n) {
  // 保留到 4 位小数，避免浮点误差
  return Math.round(n * 10000) / 10000;
}

/**
 * 校验单条 claim。
 * @returns {{ok:boolean, reason?:string, citations?:object[]}}
 */
export function verifyClaim(claim, posts) {
  if (!claim || typeof claim.text !== "string" || !claim.text.trim()) {
    return { ok: false, reason: "empty_text" };
  }
  const text = claim.text.trim();
  const refs = Array.isArray(claim.refs) ? claim.refs : [];

  /* 闸 1：引用完整性 */
  if (refs.length === 0) return { ok: false, reason: "no_refs" };
  const validRefs = [];
  const seenRef = new Set();
  for (const r of refs) {
    if (!Number.isInteger(r) || r < 0 || r >= posts.length) {
      return { ok: false, reason: "ref_out_of_range" };
    }
    if (seenRef.has(r)) continue;
    seenRef.add(r);
    const p = posts[r];
    // url 必须真实存在于本批 posts 集合（回链不可为空）
    if (!p || typeof p.url !== "string" || !p.url) {
      return { ok: false, reason: "ref_url_missing" };
    }
    validRefs.push(r);
  }
  if (validRefs.length === 0) return { ok: false, reason: "no_refs" };

  /* 闸 4：合规词（成本最低，先拦） */
  for (const w of BANNED_PHRASES) {
    if (text.includes(w)) return { ok: false, reason: "banned_phrase:" + w };
  }

  /* 闸 3：数字一致性
   * 放在字面依据之前：编造数字是最严重的幻觉，必须报出精确原因，
   * 而不是被笼统归为「依据不足」。 */
  const allowed = allowedNumbersForRefs(validRefs, posts);
  const claimNums = [];
  for (const s of extractArabicNumbers(text)) claimNums.push(Number(s));
  for (const c of extractChineseNumbers(text)) if (c.value !== null) claimNums.push(c.value);
  for (const n of claimNums) {
    if (!Number.isFinite(n)) continue;
    const key = roundNum(n);
    // 允许 ±0.05 的表述误差（如 1.3 与 1.30）
    let hit = false;
    for (const a of allowed) {
      if (Math.abs(a - key) <= 0.05) {
        hit = true;
        break;
      }
    }
    if (!hit) return { ok: false, reason: "unsupported_number:" + n };
  }

  /* 闸 2：字面依据 */
  const sourceNorms = validRefs.map((i) =>
    normForCompare((posts[i].title || "") + " " + (posts[i].plainExcerpt || ""))
  );
  const clauses = splitClauses(text);
  if (clauses.length === 0) return { ok: false, reason: "no_meaningful_clause" };

  let covered = 0;
  let strongHit = 0;
  for (const clause of clauses) {
    const cn = normForCompare(clause);
    let bestLcs = 0;
    let isCovered = false;
    for (const src of sourceNorms) {
      const { lcs } = clauseEvidence(cn, src);
      if (lcs > bestLcs) bestLcs = lcs;
      if (!isCovered && isClauseCovered(cn, src)) isCovered = true;
    }
    if (isCovered) covered++;
    if (bestLcs >= 8) strongHit++;
  }
  const ratio = covered / clauses.length;
  // 至少 60% 分句有依据，且存在一处 8 字以上强命中（防止只靠泛词拼凑）
  if (ratio < 0.6 || strongHit === 0) {
    return { ok: false, reason: "insufficient_literal_support" };
  }

  /* 通过：挂载回链 */
  const citations = validRefs.map((i) => {
    const p = posts[i];
    return {
      id: p.id,
      title: p.title,
      url: p.url,
      author: p.author,
      editTime: p.editTime,
      voteUp: p.voteUp,
      commentCount: p.commentCount,
    };
  });

  return { ok: true, citations: dedupeCitations(citations), refs: validRefs };
}

/** 取正文首句（用于规则降级摘录） */
export function firstSentence(text, maxLen = 80) {
  let s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  // 剥掉开头的列表序号 / 项目符号（如 "01 "、"1、"、"· "、"・"）
  s = s.replace(/^[\d０-９]{1,3}\s*[.、)）:：]?\s*/, "");
  s = s.replace(/^[·•・\-*]\s*/, "");
  // 剥掉开头成对/未闭合的引号（正文被截断时常留下半个引号），可连续出现
  s = s.replace(/^(?:[「『“"'”’」]+\s*)+/, "");
  if (!s) return "";
  const m = s.match(/^[\s\S]*?[。！？!?；;]/);
  let out = m ? m[0] : s;
  out = out.trim();
  // 去掉结尾孤立的右引号
  out = out.replace(/[」』”’"']+$/, "").trim();
  if (out.length > maxLen) out = out.slice(0, maxLen).trim() + "…";
  return out;
}

/**
 * 在帖子正文里挑「最相关」的摘录句。
 *
 * 规则（按优先级，始终只摘原文）：
 *   1. 默认取正文首句 —— 与任务书「取 plainExcerpt 首句摘录」一致；
 *   2. 若首句不含任何维度关键词、或去掉关键词后几乎没有实质内容，
 *      则往后找第一句「含维度关键词且有实质内容」的句子；
 *   3. 都没有，仍退回首句。
 * 这样既守住任务书的首句口径，又避免宿舍维度摘到「三调加班」这类跑题首句。
 */
export function pickRelevantSentence(post, keywords = [], maxLen = 80) {
  const body = String(post.plainExcerpt || "").replace(/\s+/g, " ").trim();
  if (!body) {
    // 正文为空时，标题是问句（如「周边环境怎么样 ?」）没有信息量，不作为归纳摘录；
    // 该帖仍会展示在原文列表里，只是不被提炼成结论。
    if (/[?？]$/.test(String(post.title || "").trim())) return "";
    return firstSentence(post.title, maxLen);
  }

  const sentences = body.split(/(?<=[。！？!?；;])/).map((x) => x.trim()).filter(Boolean);
  const first = sentences[0] || body;
  const kws = Array.isArray(keywords) ? keywords : [];

  const substantive = (s) => {
    let residual = s;
    for (const kw of kws) residual = residual.split(kw).join("");
    residual = residual.replace(/[\s\p{P}]/gu, "");
    return residual.length >= 6;
  };
  const hasKw = (s) => kws.some((kw) => s.includes(kw));

  // 首句已经贴题且有实质 → 直接用（最符合任务书口径）
  if (kws.length === 0 || (hasKw(first) && substantive(first))) {
    return firstSentence(first, maxLen);
  }
  // 否则往后找贴题且有实质的句子
  for (let i = 1; i < sentences.length; i++) {
    if (hasKw(sentences[i]) && substantive(sentences[i])) {
      return firstSentence(sentences[i], maxLen);
    }
  }
  return firstSentence(first, maxLen);
}

/**
 * 规则降级：Top 3 原帖摘录。
 * 摘录句优先选含该维度关键词的句子，让降级内容更贴题。
 */
export function buildFallbackClaims(posts, topN = 3, keywords = [], exclude = null) {
  const sorted = posts.slice().sort((a, b) => {
    if (b.voteUp !== a.voteUp) return b.voteUp - a.voteUp;
    if (b.commentCount !== a.commentCount) return b.commentCount - a.commentCount;
    return (b.editTime || 0) - (a.editTime || 0);
  });
  const kws = Array.isArray(keywords) ? keywords : [];
  const claims = [];
  const used = new Set();
  for (const p of sorted) {
    if (claims.length >= topN) break;
    const sentence = pickRelevantSentence(p, kws);
    if (!sentence) continue;
    // 摘录必须贴题：句子（或标题）里至少命中一个本维度关键词，否则不当作本维度摘录
    if (kws.length > 0 && !kws.some((kw) => sentence.includes(kw) || String(p.title || "").includes(kw))) continue;
    const nk = normForCompare(sentence);
    if (!nk || used.has(nk) || (exclude && exclude.has(nk))) continue;
    used.add(nk);
    claims.push({
      text: sentence,
      refs: [posts.indexOf(p)],
      citations: [
        {
          id: p.id,
          title: p.title,
          url: p.url,
          author: p.author,
          editTime: p.editTime,
          voteUp: p.voteUp,
          commentCount: p.commentCount,
        },
      ],
      excerpted: true,
    });
  }
  return claims;
}

/**
 * 汇总校验 + 降级决策。
 *
 * @param {object} args
 * @param {Array} args.claims LLM 原始结论
 * @param {Array} args.posts 归一化帖子（本维度，已排序）
 * @param {object} args.llmMeta summarizer 返回的 {ok, reason, attempts, model}
 * @returns {object} 最终可展示的归纳结果
 */
export function verifyAndFinalizeSummary({ claims, posts, llmMeta = {}, keywords = [], dimensionKey = "", school = "" } = {}) {
  const list = Array.isArray(posts) ? posts : [];
  const aliases = school ? schoolAliases(school) : [];

  /* 样本不足：不做任何归纳 */
  if (list.length < MIN_POSTS_FOR_SUMMARY) {
    return {
      sufficient: false,
      mode: "insufficient",
      degraded: "",
      notice: NOTICE_INSUFFICIENT,
      claims: [],
      stats: { total: list.length, accepted: 0, rejected: 0, rejections: [] },
    };
  }

  const rawClaims = Array.isArray(claims) ? claims : [];
  const accepted = [];
  const rejections = [];

  for (const c of rawClaims) {
    const v = verifyClaim(c, list);
    if (!v.ok) {
      rejections.push({ text: String((c && c.text) || "").slice(0, 120), reason: v.reason });
      continue;
    }
    // 闸 5：结论不得夹带其他学校名（防跨校串扰）
    if (aliases.length > 0 && findOtherSchools(c.text, aliases).length > 0) {
      rejections.push({ text: String(c.text).slice(0, 120), reason: "foreign_school" });
      continue;
    }
    // 闸 6：结论必须直接属于所在维度（实时与预置共用同一套规则）
    if (dimensionKey && !claimBelongsToDimension(c.text, dimensionKey)) {
      rejections.push({ text: String(c.text).slice(0, 120), reason: "off_dimension" });
      continue;
    }
    if (accepted.some((prev) => isNearDuplicate(prev.text, c.text))) {
      rejections.push({ text: String(c.text).slice(0, 120), reason: "duplicate" });
      continue;
    }
    if (accepted.length >= MAX_CLAIMS_PER_DIMENSION) {
      rejections.push({ text: String(c.text).slice(0, 120), reason: "over_cap" });
      continue;
    }
    accepted.push({ text: String(c.text).trim(), refs: v.refs, citations: v.citations });
  }

  const stats = {
    total: rawClaims.length,
    accepted: accepted.length,
    rejected: rejections.length,
    rejections,
  };

/* LLM 明确失败，或校验后一条有效结论都没有 → 规则降级 */
  const llmOk = llmMeta && llmMeta.ok !== false;
  if (!llmOk || accepted.length === 0) {
    const fallback = buildFallbackClaims(list, 3, keywords);
    if (fallback.length === 0) {
      // 帖子连摘要都没有：仍然给出结构化结果，但不编造任何句子
      return {
        sufficient: true,
        mode: "fallback_rule",
        degraded: "llm",
        notice: NOTICE_FALLBACK,
        claims: [],
        stats,
        llm: { ok: !!llmOk, reason: (llmMeta && llmMeta.reason) || "" },
      };
    }
    return {
      sufficient: true,
      mode: "fallback_rule",
      degraded: "llm",
      notice: NOTICE_FALLBACK,
      claims: fallback,
      stats,
      llm: { ok: !!llmOk, reason: (llmMeta && llmMeta.reason) || "" },
    };
  }

  /* LLM 成功但结论过少：从原帖补不重复摘录，补足到目标条数。
     只改展示用的 claims，不改 stats.accepted（仍为 LLM 校验通过数），
     也不改 mode/notice——补的是原文摘录，仍逐条带真实回链。 */
  if (accepted.length > 0 && accepted.length < TARGET_CLAIMS_PER_DIMENSION) {
    const exclude = new Set(accepted.map((c) => normForCompare(c.text)));
    const need = TARGET_CLAIMS_PER_DIMENSION - accepted.length;
    // 先扩池取全部候选，再过滤，最后截断到 need。
    // 若先按缺口截断再过滤，前几条恰好撞重复时就会补不满，即使后面还有合格原帖。
    const extra = buildFallbackClaims(list, list.length, keywords, exclude)
      .filter((c) => !accepted.some((prev) => isNearDuplicate(prev.text, c.text)))
      // 补充摘录同样过维度闸门，绝不把食堂/宿舍帖补进城市生活
      .filter((c) => !dimensionKey || claimBelongsToDimension(c.text, dimensionKey))
      .slice(0, need);
    for (const c of extra) accepted.push(c);
    // accepted 元素没有顶层 voteUp（在 citations[*].voteUp 里），
    // 直接比较 a.voteUp 恒为 0、排序是空操作；改按引用帖的最高赞同排序。
    const topVote = (c) => Math.max(0, ...((c.citations || []).map((x) => Number(x.voteUp) || 0)));
    accepted.sort((a, b) => topVote(b) - topVote(a));
  }

  return {
    sufficient: true,
    mode: "llm",
    degraded: "",
    notice: "",
    claims: accepted,
    stats,
    llm: { ok: true, attempts: (llmMeta && llmMeta.attempts) || 0, model: (llmMeta && llmMeta.model) || "" },
  };
}
