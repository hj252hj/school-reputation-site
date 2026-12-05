/**
 * relevance.js —— 学校相关性过滤与摘录锚定（防跨校串扰）
 *
 * 背景：知乎搜索「XX大学 宿舍」常返回「盘点全国高校宿舍」这类多校盘点帖，
 * 或标题里带所查学校、但正文摘要里夹着别校段落的帖子。直接展示摘录会把
 * 别的学校的情况算到目标学校头上，属于事实性串扰。
 *
 * 口径（保守优先，宁可少展示也不串校）：
 *   1. 学校别名表：全名 + 去掉「大学/学院」后缀的简称 + 常见简称（清华 / 北大 / 安师大 …）。
 *   2. 帖子标题与正文都没有所查学校别名 → 整帖剔除。
 *   3. 摘录锚定：只要满足下列任一条件，摘录就只保留「含所查学校别名、且不含任何
 *      其他学校名」的句子，其余句子一律不展示：
 *        a. 标题没有所查学校别名（只在正文里顺带提到）；
 *        b. 标题同时出现 >= 2 所其他学校（多校盘点帖）；
 *        c. 正文摘要里出现了其他学校名。
 *   4. 锚定后一句都没剩：
 *        - 标题本身明确指向所查学校（且不含其他校名）→ 保留，摘录置空，只留「标题 + 原文链接」；
 *        - 否则整帖剔除。
 *   5. 被截取或置空的帖子同时清空精选评论（评论无法确认指向哪所学校）。
 */

/** 常见高校后缀，用于派生简称 */
const SUFFIXES = ["职业技术学院", "职业学院", "科学技术大学", "理工大学", "师范大学", "科技大学", "交通大学", "工业大学", "农业大学", "大学", "学院"];

/** 额外补充的常见简称（无法由后缀规则派生） */
const EXTRA_ALIASES = {
  清华大学: ["清华"],
  北京大学: ["北大"],
  浙江大学: ["浙大"],
  复旦大学: ["复旦"],
  南京大学: ["南大"],
  上海交通大学: ["上交", "上海交大", "交大"],
  武汉大学: ["武大"],
  华中科技大学: ["华科", "华中科大"],
  同济大学: ["同济"],
  安徽师范大学: ["安师大"],
  芜湖职业技术学院: ["芜职"],
};

/**
 * 常见「其他学校」简称：正文里出现这些词（且不属于所查学校别名）就视为串入了别校内容。
 * 只收录不易与普通词汇撞车的简称。
 */
const KNOWN_OTHER_ABBREV = [
  "清华", "北大", "浙大", "复旦", "南大", "上交", "上海交大", "武大", "华科", "同济",
  "中科大", "哈工大", "北航", "北理工", "南开", "厦大", "川大", "西交", "北师大", "华南理工",
  "中山大学", "华东师大", "华师大", "东北大学", "吉大", "西工大", "电子科大",
];

/** 前缀里常见的虚词/动词字，识别校名时先剥掉 */
const LEAD_FUNC_RE = /^[和与及跟比在的是去到从对像如考上读念进入这所那该各某本其每很多好]+/;
/** 前缀以这些词结尾时视为泛指（「综合性大学」「考上大学」），不是具体校名 */
const GENERIC_SUFFIX = [
  "综合性", "研究型", "双一流", "一流", "普通", "知名", "名牌", "重点", "本科", "专科", "高等",
  "国内", "国外", "海外", "全国", "中国", "软科中国", "所有", "不同", "其他", "很多", "理工科",
  "文科", "工科", "师范类", "体验", "美好", "心仪", "理想", "心中", "各", "这", "那",
  "读", "念", "上", "考", "的", "了", "是", "在", "去", "到", "对", "考上", "考入",
];
/** 以「学院」结尾时，只有这些前缀才当作独立院校（排除「经管学院」「新闻学院」等校内院系） */
const COLLEGE_SCHOOL_RE = /(职业技术|职业|师范|理工|工业|交通|科技)$/;

/**
 * 生成某学校的可接受别名列表。
 * @param {string} school
 * @returns {string[]}
 */
export function schoolAliases(school) {
  const name = String(school || "").trim();
  if (!name) return [];
  const set = new Set([name]);
  for (const suf of SUFFIXES) {
    if (name.length > suf.length + 1 && name.endsWith(suf)) {
      set.add(name.slice(0, name.length - suf.length));
    }
  }
  const m = name.match(/^(.{2,6}?)(大学|学院)$/);
  if (m) {
    const stem = m[1];
    if (stem.length >= 2) set.add(stem);
    if (stem.length >= 2) set.add(stem + "大");
  }
  const EXPLICIT = new Set();
  for (const extra of EXTRA_ALIASES[name] || []) {
    set.add(extra);
    EXPLICIT.add(extra); // 显式登记的简称（如「北大」「浙大」）不受长度门槛限制
  }
  // 规则派生的简称要求 >=3 字，避免「中国」「北方」这类过短歧义词误命中；
  // 显式登记的简称即使只有 2 字也保留。
  return Array.from(set).filter(
    (a) => a === name || a.length >= 3 || /[a-zA-Z]/.test(a) || EXPLICIT.has(a)
  );
}

/** 帖子标题/正文里是否提到目标学校 */
export function mentionsSchool(post, aliases) {
  if (!Array.isArray(aliases) || aliases.length === 0) return true;
  const hay = String((post && post.title) || "") + " " + String((post && post.plainExcerpt) || "");
  return matchesSchoolAlias(hay, aliases);
}

/**
 * 找出文本里出现的「其他学校」名称（不含所查学校自己的别名）。
 * @param {string} text
 * @param {string[]} aliases 所查学校别名
 * @returns {string[]} 去重后的其他学校名
 */
export function findOtherSchools(text, aliases) {
  let t = String(text || "");
  if (!t) return [];
  const own = Array.from(aliases || []).sort((a, b) => b.length - a.length);
  // 先把所查学校的别名替换成占位符，剩下的校名才是「别校」
  for (const a of own) t = t.split(a).join("▲");
  const hits = new Set();
  for (const m of t.matchAll(/[一-龥]{2,5}(?:大学|学院)/g)) {
    const hit = m[0];
    const suffix = hit.endsWith("大学") ? "大学" : "学院";
    let prefix = hit.slice(0, -2).replace(LEAD_FUNC_RE, "");
    if (prefix.length < 2) continue;
    if (GENERIC_SUFFIX.some((g) => prefix.endsWith(g))) continue;
    if (suffix === "学院" && !COLLEGE_SCHOOL_RE.test(prefix)) continue;
    hits.add(prefix + suffix);
  }
  for (const k of KNOWN_OTHER_ABBREV) {
    if (t.includes(k)) hits.add(k);
  }
  return Array.from(hits);
}

/** 文本里是否出现其他学校名 */
export function hasOtherSchool(text, aliases) {
  return findOtherSchools(text, aliases).length > 0;
}

/**
 * 别名命中（子串安全版）：
 *   - 全名用 includes 即可（全名互为子串的情况极罕见，且都是完整校名）；
 *   - 简称/非全名别名必须排除「更长校名包含简称」的情况：
 *     例如「河南科技」命中「河南科技学院」时不得算作「河南科技大学」，
 *     「江西财经」命中「江西财经职业学院」时不得算作「江西财经大学」。
 * 判定方式：命中位置向后看是否紧跟「大学/学院/学校/校区」等更长校名后缀；
 *           向前看是否紧跟校名前缀（如「××河南科技大学」这种截取不常见，保守不处理）。
 */
export function aliasHits(text, alias) {
  const hay = String(text || "");
  const a = String(alias || "");
  if (!a) return false;
  // 先检测「同前缀不同后缀」的竞争校名：目标校去掉大学/学院后缀得到词干，
  // 若文本出现「词干 + 另一种后缀（学院/大学/职业学院/技术学院等）」且不等于目标全名，
  // 则是另一所学校，整条不命中目标校。
  const stem = a.replace(/(?:职业|师范|理工|科技|工业|交通|农业)?(?:大学|学院)$/, "");
  if (stem.length >= 2) {
    const competitor = new RegExp(stem + '(?:职业|师范|理工|科技|工业|交通|农业)?(?:学院|大学|学校)', 'g');
    for (const m of hay.matchAll(competitor)) {
      if (m[0] !== a) return false;
    }
  }
  // 遍历所有出现位置：只要有一处是「完整校名/确认别名」且不构成更长校名，就算命中。
  let from = 0;
  for (;;) {
    const i = hay.indexOf(a, from);
    if (i < 0) return false;
    const after = hay.slice(i + a.length);
    // 独立学院/校内院系不算本校：「江西财经大学现代经济管理学院」不是「江西财经大学」本身。
    // 仅当目标别名自身就是完整校名（以大学/学院结尾）时，才排除后面继续跟机构名的情况。
    const isFullName = /大学|学院$/.test(a);
    // 派生的截断全名（如「江西财经大」）也算完整校名前缀：后面跟「学」= 完整校名，需继续检查机构后缀。
    const isFullPrefix = isFullName || /(?:大学|学院)$/.test(a + '学') || /(?:大学|学院)$/.test(a + '院');
    if (isFullPrefix && /^(?:[一-龥]{0,10})?(?:学院|校区|分校|独立学院)/.test(after)) {
      from = i + a.length;
      continue;
    }
    if (isFullPrefix && /^学/.test(after)) {
      // 「江西财经大」+「学」= 江西财经大学，继续用完整校名判断后续机构名
      const afterFull = after.slice(1);
      if (/^(?:[一-龥]{0,10})?(?:学院|校区|分校|独立学院)/.test(afterFull)) {
        from = i + a.length;
        continue;
      }
    }
    // 简称/非全名别名：后面紧跟大学/学院等更长校名后缀则不算命中。
    if (!isFullPrefix && /^(?:大学|学院|学校|校区|职业|师范|理工|科技|工业|交通|农业|经济|管理|现代)/.test(after)) {
      from = i + a.length;
      continue;
    }
    // 前面若紧邻校名前缀（如「江西财经职业技术学院」里的「江西财经」），也不算。
    const before = hay.slice(Math.max(0, i - 6), i);
    if (!isFullName && /(?:职业|师范|理工|科技|工业|交通|农业|经济|管理)$/.test(before)) {
      from = i + a.length;
      continue;
    }
    return true;
  }
}

/** 标题/正文是否以「完整校名或确认别名」命中目标校 */
export function matchesSchoolAlias(text, aliases) {
  const hay = String(text || "");
  return (Array.isArray(aliases) ? aliases : []).some((a) => aliasHits(hay, a));
}

/** 判断是否多校盘点帖：标题里同时出现 >= 2 所其他学校 */
export function isMultiSchoolRoundup(post, aliases) {
  return findOtherSchools(String((post && post.title) || ""), aliases).length >= 2;
}

/** 按句切分正文 */
export function splitSentences(text) {
  const body = String(text || "").replace(/\s+/g, " ").trim();
  if (!body) return [];
  return body.split(/(?<=[。！？!?；;])/).map((s) => s.trim()).filter(Boolean);
}

/**
 * 摘录锚定：只保留「含所查学校别名、且不含其他学校名」的句子。
 * @returns {string} 锚定后的文本；一句都锚不到返回空串
 */
export function extractSchoolSentences(text, aliases) {
  const sentences = splitSentences(text);
  if (sentences.length === 0) return "";
  if (!Array.isArray(aliases) || aliases.length === 0) return sentences.join(" ");
  const kept = sentences.filter(
    (s) => matchesSchoolAlias(s, aliases) && !hasOtherSchool(s, aliases)
  );
  return kept.join(" ");
}

const NOTE_CLIPPED = "已按所查学校名锚定取段";
const NOTE_TITLE_ONLY = "摘录无法锚定到所查学校，仅保留标题与原文链接";

/**
 * 过滤一批原始帖子，剔除与目标学校无关的内容，并对摘录做锚定。
 * 返回 { kept, dropped, trimmed, titleOnly }：
 *   kept      —— 保留的帖子（摘录已锚定）
 *   dropped   —— 被整条剔除的帖子
 *   trimmed   —— 摘录被截取（只留锚定段落）的帖子数量
 *   titleOnly —— 摘录无法锚定、只保留标题与原文链接的帖子数量
 *
 * @param {object[]} posts 已归一化的帖子
 * @param {string} school 目标学校
 */
export function filterBySchoolRelevance(posts, school, options = {}) {
  const list = Array.isArray(posts) ? posts : [];
  const aliases = schoolAliases(school);
  if (aliases.length === 0) return { kept: list, dropped: [], trimmed: 0, titleOnly: 0, relaxed: false };
  const relaxedMode = options && options.relaxed === true;

  const kept = [];
  const dropped = [];
  let trimmed = 0;
  let titleOnly = 0;

  for (const p of list) {
    const title = String((p && p.title) || "");
    const body = String((p && p.plainExcerpt) || "");
    const titleHas = matchesSchoolAlias(title, aliases);
    const bodyHas = matchesSchoolAlias(body, aliases);

    // 标题与正文都没提到所查学校：整帖剔除
    if (!titleHas && !bodyHas) {
      dropped.push(p);
      continue;
    }

    if (relaxedMode) {
      // 第 2 档：公开讨论较少 —— 标题或正文含校名/简称即收，明示放宽口径，绝不跨校串扰。
      kept.push({
        ...p,
        relevanceNote: '该维度公开讨论较少，已放宽收录口径：仅要求标题或正文含所查学校名/简称',
      });
      continue;
    }

    const titleOthers = findOtherSchools(title, aliases);
    const roundup = titleOthers.length >= 2;
    const bodyHasOther = hasOtherSchool(body, aliases);
    const needClip = !titleHas || roundup || bodyHasOther;

    if (!needClip) {
      kept.push(p);
      continue;
    }

    const clipped = extractSchoolSentences(body, aliases);
    if (clipped) {
      if (clipped !== body.replace(/\s+/g, " ").trim()) trimmed++;
      kept.push({
        ...p,
        plainExcerpt: clipped,
        excerpt: clipped,
        relevanceNote: NOTE_CLIPPED,
        featuredComments: [],
        commentNote: "",
      });
      continue;
    }

    // 摘录一句都锚不到：标题明确指向所查学校且未夹带别校 → 只留标题 + 原文链接；否则整帖剔除
    if (titleHas && !roundup && titleOthers.length === 0) {
      titleOnly++;
      kept.push({
        ...p,
        plainExcerpt: "",
        excerpt: "",
        relevanceNote: NOTE_TITLE_ONLY,
        featuredComments: [],
        commentNote: "",
      });
      continue;
    }
    dropped.push(p);
  }

  return { kept, dropped, trimmed, titleOnly, relaxed: !!relaxedMode };
}

/**
 * 三档过滤入口：
 *   1) 严格锚定；
 *   2) 严格后不足 min 条 → 放宽为「标题或正文含校名/简称即收」，并标注；
 *   3) 放宽后仍不足 → 保留原结果，由上层标 insufficient / 前端提示「公开讨论不足」。
 */
export function filterWithFallback(posts, school, min = 3) {
  const strict = filterBySchoolRelevance(posts, school)
  if (strict.kept.length >= min) return { ...strict, tier: 'strict' }
  const relaxed = filterBySchoolRelevance(posts, school, { relaxed: true })
  return { ...relaxed, tier: relaxed.kept.length >= min ? 'relaxed' : 'insufficient' }
}
