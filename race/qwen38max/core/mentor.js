// core/mentor.js —— 导师正面口碑卡（纯 ESM，零 Node 依赖）
// 只聚合正面公开帖；严禁输出任何分数、星级、排名字段。

import { normalizePost } from "./classifier.js";

const POSITIVE_WORDS = [
  "推荐", "负责", "人品好", "耐心", "学术强", "神仙导师", "nice", "Nice", "NICE",
  "很好", "尊重学生", "人很好", "导师好", "好导师", "良心", "靠谱", "温柔", "开明", "不压榨",
];

const NEGATIVE_WORDS = [
  "避雷", "压榨", "延毕", "劝退", "坑", "差评", "PUA", "pua", "别选", "快跑", "剥削",
  "黑心", "师德", "举报", "慎选", "远离", "千万别", "不要选", "垃圾",
];

function containsAny(text, words) {
  return words.some((w) => text.includes(w));
}

export function aggregateMentor({ school, mentor, rawPosts, nowSec = Math.floor(Date.now() / 1000) }) {
  const items = [];
  const seen = new Set();
  for (const raw of rawPosts || []) {
    const post = normalizePost(raw, "zhihu_search");
    const dedupeKey = post.url || post.id;
    if (!dedupeKey || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const haystack = post.title + "\n" + post.plainExcerpt;
    const positive = containsAny(haystack, POSITIVE_WORDS);
    const negative = containsAny(haystack, NEGATIVE_WORDS);
    if (!positive || negative) continue;
    items.push({
      id: post.id,
      title: post.title,
      plainExcerpt: post.plainExcerpt,
      url: post.url,
      author: post.author,
      editTime: post.editTime,
      voteUp: post.voteUp,
      commentCount: post.commentCount,
      featuredComments: post.featuredComments,
      commentNote: post.commentNote,
    });
  }
  items.sort((a, b) => b.voteUp - a.voteUp || b.commentCount - a.commentCount);
  return {
    school,
    mentor,
    nowSec,
    note: "口碑推荐，非全面评价",
    disclaimer: "仅收录公开正面讨论，未收录不代表负面",
    items,
  };
}
