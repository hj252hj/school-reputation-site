/**
 * mentor.js —— 导师口碑卡（只聚合正面公开帖）
 *
 * 硬约束：
 *   - 只收录「正向信号词命中 且 不含任何负向/避雷词」的帖子；
 *   - 绝不输出分数、星级、排名、等级等任何可被读成评价的数值字段；
 *   - 固定 disclaimer：「仅收录公开正面讨论，未收录不代表负面」，
 *     从语义上杜绝「没上榜 = 差评」的误读。
 */

import { normalizeAndDedupe, comparePosts } from "./classifier.js";

export const MENTOR_NOTE = "口碑推荐，非全面评价";
export const MENTOR_DISCLAIMER = "仅收录公开正面讨论，未收录不代表负面";

/** 正向信号词 */
export const POSITIVE_WORDS = Object.freeze([
  "推荐", "负责", "人品好", "耐心", "学术强", "神仙导师", "nice", "很好",
  "尊重学生", "关心学生", "认真", "靠谱", "平易近人", "水平高", "带得好",
  "受益", "感谢", "好导师", "良心", "照顾学生", "不push", "鼓励",
]);

/** 负向 / 避雷词（命中任意一个即整条剔除） */
export const NEGATIVE_WORDS = Object.freeze([
  "避雷", "压榨", "延毕", "劝退", "坑", "差评", "PUA", "别选", "快跑",
  "剥削", "不负责", "甩手掌柜", "pua", "push", "挂名", "克扣", "抢一作",
  "辱骂", "歧视", "威胁", "不放人", "卡毕业", "劣迹",
]);

/** 关键词命中（英文词按词边界，中文按子串） */
function hitAny(text, words) {
  const hay = String(text || "");
  const lower = hay.toLowerCase();
  const hits = [];
  for (const w of words) {
    const wl = w.toLowerCase();
    if (/^[a-z]+$/.test(wl)) {
      const re = new RegExp("\\b" + wl + "\\b");
      if (re.test(lower)) hits.push(w);
    } else if (hay.includes(w)) {
      hits.push(w);
    }
  }
  return hits;
}

/** 帖子是否命中导师名（mentor 为空则视为不过滤） */
function mentionsMentor(post, mentor) {
  if (!mentor) return true;
  const hay = (post.title || "") + " " + (post.plainExcerpt || "");
  return hay.includes(mentor);
}

/**
 * 聚合某校某导师的正面公开帖。
 *
 * @returns {{
 *   school: string, mentor: string,
 *   note: string, disclaimer: string,
 *   items: object[], count: number,
 *   meta: { scanned: number, positive: number, excludedNegative: number, excludedNoSignal: number }
 * }}
 */
export function aggregateMentor({ school, mentor, rawPosts, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const posts = normalizeAndDedupe(rawPosts);
  const items = [];
  let excludedNegative = 0;
  let excludedNoSignal = 0;
  let scanned = 0;

  for (const p of posts) {
    if (!mentionsMentor(p, mentor)) continue;
    scanned++;
    const hay = (p.title || "") + " " + (p.plainExcerpt || "");

    // 负向扫描文本：先摘掉正向否定式（如「不push」），避免「不push」被 push 误判
    const negHay = hay
      .replace(/不\s*push/gi, " ")
      .replace(/不\s*pua/gi, " ");

    // 负向词优先：只要沾到避雷/压榨类，直接排除
    const neg = hitAny(negHay, NEGATIVE_WORDS);
    if (neg.length > 0) {
      excludedNegative++;
      continue;
    }
    const pos = hitAny(hay, POSITIVE_WORDS);
    if (pos.length === 0) {
      excludedNoSignal++;
      continue;
    }

    // 只输出展示所需字段，绝不带任何分数/星级/排名
    items.push({
      id: p.id,
      title: p.title,
      excerpt: p.plainExcerpt,
      url: p.url,
      author: p.author,
      editTime: p.editTime,
      voteUp: p.voteUp,
      commentCount: p.commentCount,
      featuredComments: p.featuredComments,
      commentNote: p.commentNote,
      matchedPositive: pos,
    });
  }

  items.sort(comparePosts);

  return {
    school: school || "",
    mentor: mentor || "",
    generatedAt: nowSec,
    note: MENTOR_NOTE,
    disclaimer: MENTOR_DISCLAIMER,
    count: items.length,
    items,
    meta: { scanned, positive: items.length, excludedNegative, excludedNoSignal },
  };
}
