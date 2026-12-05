/**
 * mentor.js —— 导师口碑卡（只聚合正面公开帖）
 *
 * 硬约束：
 *   - 只收录「正向信号词命中 且 不含任何负向/避雷词」的帖子；
 *   - 绝不输出分数、星级、排名、等级等任何可被读成评价的数值字段；
 *   - 固定 disclaimer：「仅收录公开正面讨论，未收录不代表负面」，
 *     从语义上杜绝「没上榜 = 差评」的误读；
 *   - 相关性过滤：必须同时命中目标学校与目标导师，且剔除夏令营/招生通知类
 *     非口碑帖与其他学校的导师帖，避免把无关内容算到该导师头上。
 */

import { normalizeAndDedupe, comparePosts } from "./classifier.js";
import { schoolAliases, matchesSchoolAlias } from "./relevance.js";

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

/**
 * 非口碑帖特征词：夏令营 / 招生通知 / 宣讲会 / 报名公告等。
 * 这类帖子即使含导师名与正面词，也不代表学生对导师的评价，必须剔除。
 */
export const NON_REVIEW_WORDS = Object.freeze([
  "夏令营", "暑期学校", "招生简章", "招生通知", "招生公告", "招生宣讲",
  "宣讲会", "报名通知", "报名方式", "报名入口", "申请材料", "推免生",
  "保研夏令营", "开放日", "硕博连读申请", "调剂信息", "调剂通知",
  "招聘启事", "诚聘", "博士后招聘", "招生目录", "考试大纲", "录取名单",
  "拟录取", "复试通知", "复试安排", "报到须知", "缴费通知",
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

/** 导师姓名归一：去掉「老师/教授/导师」等称谓后缀，便于匹配 */
function mentorStems(mentor) {
  const raw = String(mentor || "").trim();
  if (!raw) return [];
  const stems = new Set([raw]);
  const stripped = raw.replace(/(老师|教授|导师|先生|女士|老师)$/, "").trim();
  if (stripped && stripped.length >= 2) stems.add(stripped);
  return Array.from(stems);
}

/** 帖子是否提到目标学校（school 为空则不过滤） */
function mentionsSchool(post, school) {
  if (!school) return true;
  const hay = (post.title || "") + " " + (post.plainExcerpt || "");
  const aliases = schoolAliases(school);
  return matchesSchoolAlias(hay, aliases);
}

/**
 * 聚合某校某导师的正面公开帖。
 *
 * @returns {{
 *   school: string, mentor: string,
 *   note: string, disclaimer: string,
 *   items: object[], count: number,
 *   meta: { scanned: number, positive: number, excludedNegative: number,
 *           excludedNoSignal: number, excludedOtherSchool: number,
 *           excludedNonReview: number }
 * }}
 */
export function aggregateMentor({ school, mentor, rawPosts, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const posts = normalizeAndDedupe(rawPosts);
  const items = [];
  let excludedNegative = 0;
  let excludedNoSignal = 0;
  let excludedOtherSchool = 0;
  let excludedNonReview = 0;
  let scanned = 0;

  const stems = mentorStems(mentor);

  for (const p of posts) {
    const hay = (p.title || "") + " " + (p.plainExcerpt || "");

    // 相关性闸 1：必须提到目标导师（支持「张老师」→「张」这类称谓剥离匹配）
    if (stems.length > 0 && !stems.some((s) => hay.includes(s))) continue;

    // 相关性闸 2：必须提到目标学校，剔除其他学校的导师帖
    if (!mentionsSchool(p, school)) {
      excludedOtherSchool++;
      continue;
    }

    // 相关性闸 3：剔除夏令营 / 招生通知等非口碑帖
    const nonReview = hitAny(hay, NON_REVIEW_WORDS);
    if (nonReview.length > 0) {
      excludedNonReview++;
      continue;
    }

    scanned++;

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
    meta: {
      scanned,
      positive: items.length,
      excludedNegative,
      excludedNoSignal,
      excludedOtherSchool,
      excludedNonReview,
    },
  };
}
