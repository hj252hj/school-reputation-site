/**
 * classifier.js —— 帖子归一化 / 五维归类 / 时间分层 / 排序
 *
 * 数据来源：知乎开放平台「知乎搜索」「全网搜索」的 Item 结构（见 http-api.md）。
 * 关键口径：
 *   - ContentText 是带 <em> 高亮的摘要（不是全文），plainExcerpt 必须剥干净标签；
 *   - CommentInfoList 是可选字段，只有 Content，没有点赞数 —— 只能标「平台精选，非按赞排序」；
 *   - 时间分层一律按 EditTime（最后编辑时间），缺失时间戳归 older；
 *   - voteUp === 0 的冷门帖必须全量保留，不按赞过滤。
 */

import { stripHtml, toPlainText } from "./text.js";

/** 五维定义：key → 中文标签 + 关键词 */
export const DIMENSIONS = Object.freeze({
  dorm: {
    label: "宿舍",
    keywords: ["宿舍", "寝室", "住宿", "上床下桌", "独卫", "空调", "热水", "六人间", "四人间", "床铺", "宿管"],
  },
  food: {
    label: "食堂",
    keywords: ["食堂", "饭菜", "伙食", "餐厅", "口味", "早餐", "外卖", "打饭", "窗口", "麻辣香锅"],
  },
  career: {
    label: "就业",
    keywords: ["就业", "找工作", "招聘", "校招", "实习", "保研", "考研", "offer", "薪资", "签约", "秋招", "春招"],
  },
  study: {
    label: "学习氛围",
    keywords: ["学习", "自习", "图书馆", "学风", "课程", "老师", "教授", "考试", "挂科", "绩点", "上课", "科研"],
  },
  city: {
    label: "城市生活",
    keywords: ["城市", "交通", "地铁", "公交", "周边", "逛街", "商场", "生活成本", "气候", "外卖", "娱乐", "位置"],
  },
});

export const DIMENSION_KEYS = Object.freeze(Object.keys(DIMENSIONS));

/** 时间分层阈值（秒） */
export const TIME_WINDOWS = Object.freeze({
  RECENT_3M: 90 * 86400,
  WITHIN_1Y: 365 * 86400,
});

/** 某维度最少样本数，低于则数据不足、禁止调 AI */
export const MIN_POSTS_PER_DIMENSION = 3;

export const COMMENT_NOTE_FEATURED = "平台精选，非按赞排序";
export const DEFAULT_AUTHOR = "知乎用户";

/** 安全取整数值，非法返回 0 */
function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/**
 * 归一化一条原始知乎 Item → 统一帖子对象。
 * 幂等：传入已归一化对象时原样补齐。
 *
 * @param {object} rawItem 知乎搜索返回的 Item
 * @param {string} source 数据来源标记
 */
export function normalizePost(rawItem, source = "zhihu_search") {
  const raw = rawItem && typeof rawItem === "object" ? rawItem : {};

  // id 优先级：ContentID > Url 派生；都缺失时用内容哈希保证稳定
  // 幂等：已归一化对象（来自相关性过滤等前置链路）直接补齐字段，不重新解析
  if (rawItem && typeof rawItem === "object" && rawItem.__normalized === true) {
    return {
      id: String(rawItem.id || ""),
      title: String(rawItem.title || ""),
      excerpt: String(rawItem.excerpt || ""),
      plainExcerpt: String(rawItem.plainExcerpt || ""),
      url: String(rawItem.url || ""),
      author: String(rawItem.author || DEFAULT_AUTHOR),
      editTime: toInt(rawItem.editTime),
      voteUp: toInt(rawItem.voteUp),
      commentCount: toInt(rawItem.commentCount),
      featuredComments: Array.isArray(rawItem.featuredComments) ? rawItem.featuredComments : [],
      commentNote: String(rawItem.commentNote || ""),
      source: String(rawItem.source || source),
      relevanceNote: String(rawItem.relevanceNote || ""),
      __normalized: true,
    };
  }

  const contentId = raw.ContentID != null ? String(raw.ContentID) : "";
  const url = typeof raw.Url === "string" ? raw.Url.trim() : "";
  const id = contentId || (url ? "url:" + simpleHash(url) : "h:" + simpleHash(JSON.stringify(raw).slice(0, 200)));

  const title = toPlainText(raw.Title || raw.Headline || "");
  const excerpt = typeof raw.ContentText === "string" ? raw.ContentText : "";
  const plainExcerpt = toPlainText(excerpt);

  const authorRaw = typeof raw.AuthorName === "string" ? raw.AuthorName.trim() : "";
  const author = authorRaw || DEFAULT_AUTHOR;

  const editTime = toInt(raw.EditTime);

  // 精选评论：仅当 CommentInfoList 为非空数组时提取 Content
  const featuredComments = [];
  if (Array.isArray(raw.CommentInfoList)) {
    for (const c of raw.CommentInfoList) {
      if (!c) continue;
      const text = typeof c === "string" ? c : typeof c.Content === "string" ? c.Content : "";
      const clean = toPlainText(text);
      if (clean) featuredComments.push(clean);
    }
  }

  return {
    id,
    title,
    excerpt,
    plainExcerpt,
    url,
    author,
    editTime,
    voteUp: toInt(raw.VoteUpCount),
    commentCount: toInt(raw.CommentCount),
    featuredComments,
    commentNote: featuredComments.length > 0 ? COMMENT_NOTE_FEATURED : "",
    source,
    __normalized: true,
  };
}

/** 稳定的短哈希（仅用于无 id 时的兜底，非加密用途） */
function simpleHash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

/** 判断帖子属于哪些维度（可多主题命中） */
export function matchDimensions(post) {
  const haystack = (post.title || "") + " " + (post.plainExcerpt || "");
  const hits = [];
  for (const key of DIMENSION_KEYS) {
    const { keywords } = DIMENSIONS[key];
    if (keywords.some((kw) => haystack.includes(kw))) hits.push(key);
  }
  return hits;
}

/**
 * 按最后编辑时间分层。nowSec 缺省取当前时间。
 * 时间戳缺失/非正数 → older。
 */
export function classifyTimeLayer(editTime, nowSec = Math.floor(Date.now() / 1000)) {
  const t = toInt(editTime);
  if (!t || t <= 0) return "older";
  const age = nowSec - t;
  if (age < 0) return "recent3m"; // 未来时间戳（时钟偏差）按最新处理
  if (age <= TIME_WINDOWS.RECENT_3M) return "recent3m";
  if (age <= TIME_WINDOWS.WITHIN_1Y) return "within1y";
  return "older";
}

/** 排序比较器：voteUp 降序 → commentCount 降序 → 时间降序（保证确定性） */
export function comparePosts(a, b) {
  if (b.voteUp !== a.voteUp) return b.voteUp - a.voteUp;
  if (b.commentCount !== a.commentCount) return b.commentCount - a.commentCount;
  if (b.editTime !== a.editTime) return b.editTime - a.editTime;
  return String(a.id).localeCompare(String(b.id));
}

/** 规范化链接：去掉查询串与锚点，utm 参数不同的同一篇回答视为同一条 */
export function canonicalUrl(url) {
  const s = String(url || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    return (u.origin + u.pathname).replace(/\/+$/, "").toLowerCase();
  } catch {
    return s.split("?")[0].split("#")[0].replace(/\/+$/, "").toLowerCase();
  }
}

/**
 * 归一化 + 去重（按 id，其次按规范化 url）。
 * 保留首次出现的那条；若后出现者字段更完整（有作者/有赞），用其补齐空字段。
 */
export function normalizeAndDedupe(rawPosts, source) {
  const list = Array.isArray(rawPosts) ? rawPosts : [];
  const byKey = new Map();
  for (const raw of list) {
    const post = normalizePost(raw, source);
    const keys = [post.id, canonicalUrl(post.url)].filter(Boolean);
    let existing = null;
    for (const k of keys) {
      if (byKey.has(k)) {
        existing = byKey.get(k);
        break;
      }
    }
    if (existing) {
      // 补齐空字段，不覆盖已有值
      for (const f of ["title", "plainExcerpt", "author", "editTime", "voteUp", "commentCount"]) {
        if (!existing[f] && post[f]) existing[f] = post[f];
      }
      if (existing.featuredComments.length === 0 && post.featuredComments.length > 0) {
        existing.featuredComments = post.featuredComments;
        existing.commentNote = COMMENT_NOTE_FEATURED;
      }
      for (const k of keys) if (!byKey.has(k)) byKey.set(k, existing);
      continue;
    }
    for (const k of keys) byKey.set(k, post);
    byKey.set(post.id, post);
  }
  // 按对象去重
  return Array.from(new Set(byKey.values()));
}

/**
 * 五维聚合。
 *
 * @returns {{
 *   school: string,
 *   generatedAt: number,
 *   dimensions: Record<string, object>,
 *   allPosts: object[]
 * }}
 */
export function classifyAndAggregateSchool({
  school,
  rawPosts,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const posts = normalizeAndDedupe(rawPosts);
  const dimensions = {};

  for (const key of DIMENSION_KEYS) {
    const matched = posts.filter((p) => matchDimensions(p).includes(key));
    // 同维度内二次去重（id/url）
    const seen = new Set();
    const unique = [];
    for (const p of matched) {
      const k = p.id || p.url;
      if (seen.has(k)) continue;
      seen.add(k);
      unique.push(p);
    }
    unique.sort(comparePosts);

    const layers = { recent3m: [], within1y: [], older: [] };
    for (const p of unique) layers[classifyTimeLayer(p.editTime, nowSec)].push(p);

    const sufficient = unique.length >= MIN_POSTS_PER_DIMENSION;
    dimensions[key] = {
      key,
      label: DIMENSIONS[key].label,
      posts: unique,
      count: unique.length,
      sufficient,
      insufficientNote: sufficient ? "" : "数据不足",
      timeLayers: {
        recent3m: layers.recent3m.length,
        within1y: layers.within1y.length,
        older: layers.older.length,
      },
      timeBasis: "按最后编辑时间分层",
      // 冷门帖审计：0 赞帖必须一条不少地保留
      zeroVoteCount: unique.filter((p) => p.voteUp === 0).length,
      featuredCommentPosts: unique.filter((p) => p.featuredComments.length > 0).length,
    };
  }

  return {
    school: school || "",
    generatedAt: nowSec,
    dimensions,
    allPosts: posts.slice().sort(comparePosts),
  };
}
