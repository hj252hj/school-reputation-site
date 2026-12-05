// core/classifier.js —— 帖子归一化与五维聚合（纯 ESM，零 Node 依赖，可直接被 Cloudflare Worker 导入）

export const DIMENSIONS = [
  { key: "dorm", label: "宿舍" },
  { key: "food", label: "食堂" },
  { key: "career", label: "就业" },
  { key: "study", label: "学习氛围" },
  { key: "city", label: "城市生活" },
];

export const DIMENSION_KEYWORDS = {
  dorm: ["宿舍", "寝室", "室友", "宿管", "床铺", "上床下桌", "熄灯", "查寝", "独卫", "空调", "四人间", "六人间", "八人间", "洗衣", "热水"],
  food: ["食堂", "餐厅", "饭堂", "伙食", "饭菜", "外卖", "小吃", "早餐", "夜宵", "干饭", "吃饭", "菜价"],
  career: ["就业", "求职", "找工作", "实习", "校招", "秋招", "春招", "招聘", "保研", "考研", "深造", "出路", "薪资", "工资", "就业率", "毕业去向", "前途"],
  study: ["学习", "学风", "图书馆", "自习", "课程", "课堂", "考试", "绩点", "挂科", "内卷", "学术", "竞赛", "教学", "授课"],
  city: ["城市", "市区", "交通", "地铁", "公交", "高铁", "机场", "商圈", "逛街", "周边", "生活便利", "气候", "天气", "物价", "离家"],
};

const ENTITY_MAP = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " };

export function stripHtml(value) {
  return String(value ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&([a-z]+|#\d+);/gi, (m, name) => ENTITY_MAP[name.toLowerCase()] ?? m);
}

export function normalizePost(rawItem, source = "zhihu_search") {
  const raw = rawItem || {};
  const excerpt = typeof raw.ContentText === "string" ? raw.ContentText : "";
  const url = typeof raw.Url === "string" ? raw.Url : "";
  const id = raw.ContentID != null && String(raw.ContentID) !== "" ? String(raw.ContentID) : url;
  const commentInfoList = Array.isArray(raw.CommentInfoList) ? raw.CommentInfoList : [];
  const featuredComments = commentInfoList.length
    ? commentInfoList
        .map((c) => (c && typeof c.Content === "string" ? c.Content : ""))
        .filter(Boolean)
    : [];
  const editTimeRaw = Number(raw.EditTime);
  return {
    id,
    title: stripHtml(raw.Title),
    excerpt,
    plainExcerpt: stripHtml(excerpt),
    url,
    author: typeof raw.AuthorName === "string" && raw.AuthorName.trim() !== "" ? raw.AuthorName : "知乎用户",
    editTime: Number.isFinite(editTimeRaw) && editTimeRaw > 0 ? editTimeRaw : null,
    voteUp: Number.isFinite(Number(raw.VoteUpCount)) ? Number(raw.VoteUpCount) : 0,
    commentCount: Number.isFinite(Number(raw.CommentCount)) ? Number(raw.CommentCount) : 0,
    featuredComments,
    commentNote: featuredComments.length > 0 ? "平台精选，非按赞排序" : null,
    source,
  };
}

export function byHeat(a, b) {
  return b.voteUp - a.voteUp || b.commentCount - a.commentCount;
}

// 时间分层口径：按最后编辑时间（editTime）分层。
// recent3m = 90 天内；within1y = 91–365 天；older = 365 天前或缺失时间戳。
export function tierOf(editTime, nowSec) {
  if (!editTime) return "older";
  const days = Math.floor((nowSec - editTime) / 86400);
  if (days <= 90) return "recent3m";
  if (days <= 365) return "within1y";
  return "older";
}

export function classifyAndAggregateSchool({ school, rawPosts, nowSec = Math.floor(Date.now() / 1000) }) {
  const normalized = [];
  const seen = new Set();
  for (const raw of rawPosts || []) {
    const post = normalizePost(raw);
    const dedupeKey = post.url || post.id;
    if (!dedupeKey || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(post);
  }
  const dimensions = {};
  for (const dim of DIMENSIONS) {
    const keywords = DIMENSION_KEYWORDS[dim.key];
    const posts = normalized.filter((p) =>
      keywords.some((kw) => p.title.includes(kw) || p.plainExcerpt.includes(kw))
    );
    posts.sort(byHeat);
    const tierCounts = { recent3m: 0, within1y: 0, older: 0 };
    for (const p of posts) tierCounts[tierOf(p.editTime, nowSec)] += 1;
    const sufficient = posts.length >= 3;
    dimensions[dim.key] = {
      key: dim.key,
      label: dim.label,
      posts,
      postCount: posts.length,
      tierCounts,
      sufficient,
      ...(sufficient ? {} : { insufficientNote: "数据不足" }),
    };
  }
  return { school, nowSec, totalUniquePosts: normalized.length, dimensions };
}
