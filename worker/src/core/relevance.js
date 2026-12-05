/**
 * relevance.js —— 学校相关性过滤（防跨校串扰）
 *
 * 背景：知乎搜索「XX大学 宿舍」常返回「盘点全国高校宿舍」这类多校盘点帖，
 * 或标题里带其他学校名、摘要里只有一句话提到目标学校的帖子。直接归类会把
 * 别的学校的情况算到目标学校头上，属于事实性串扰，必须在归类前剔除。
 *
 * 口径（保守优先，宁可少收不串校）：
 *   1. 学校别名表：全名 + 去掉「大学/学院/职业技术学院」等后缀的简称（如「清华」「安师大」）；
 *      简称只在长度 >= 3 时启用，避免「中国」「北方」这类过短歧义词误命中。
 *   2. 帖子必须命中至少一个别名（标题或正文），否则整条剔除。
 *   3. 命中后若为「多校盘点帖」（标题同时出现 >= 2 所其他学校），则只保留
 *      包含目标学校别名的正文句子（段落截取），并在结果上打 relevanceNote 标记；
 *      若截取后没有剩余内容，整条剔除。
 */

/** 常见高校后缀，用于派生简称 */
const SUFFIXES = ["职业技术学院", "职业学院", "科学技术大学", "理工大学", "师范大学", "科技大学", "交通大学", "工业大学", "农业大学", "大学", "学院"];

/** 额外补充的常见简称（无法由后缀规则派生） */
const EXTRA_ALIASES = {
  清华大学: ["清华"],
  北京大学: ["北大", "北京大学"],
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
 * 生成某学校的可接受别名列表。
 * @param {string} school
 * @returns {string[]}
 */
export function schoolAliases(school) {
  const name = String(school || "").trim();
  if (!name) return [];
  const set = new Set([name]);
  // 去掉后缀派生简称
  for (const suf of SUFFIXES) {
    if (name.length > suf.length + 1 && name.endsWith(suf)) {
      set.add(name.slice(0, name.length - suf.length));
    }
  }
  // 规则派生：取「大学/学院」前面的部分 + 常见缩写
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

/** 帖子正文里是否提到目标学校 */
export function mentionsSchool(post, aliases) {
  if (!Array.isArray(aliases) || aliases.length === 0) return true;
  const hay = String((post && post.title) || "") + " " + String((post && post.plainExcerpt) || "");
  return aliases.some((a) => hay.includes(a));
}

/** 判断是否多校盘点帖：标题里出现 >= 2 个「XX大学/XX学院」形态的校名 */
export function isMultiSchoolRoundup(post, aliases) {
  const title = String((post && post.title) || "");
  const hits = title.match(/[一-龥]{2,8}(?:大学|学院|职业技术学院)/g) || [];
  const distinct = new Set(hits);
  const self = new Set(aliases || []);
  let others = 0;
  for (const h of distinct) {
    if (![...self].some((a) => h.includes(a) || a.includes(h))) others++;
  }
  return others >= 2;
}

/**
 * 把正文按句切开后只保留包含目标学校别名的句子。
 * @returns {string} 截取后的正文；无命中返回空串
 */
export function extractSchoolSentences(text, aliases) {
  const body = String(text || "").replace(/\s+/g, " ").trim();
  if (!body) return "";
  if (!Array.isArray(aliases) || aliases.length === 0) return body;
  const sentences = body.split(/(?<=[。！？!?；;])/).map((s) => s.trim()).filter(Boolean);
  const kept = sentences.filter((s) => aliases.some((a) => s.includes(a)));
  return kept.join("");
}

/**
 * 过滤一批原始帖子，剔除与目标学校无关的内容。
 * 返回 { kept, dropped, trimmed }：
 *   kept    —— 保留的帖子（多校盘点帖已截取正文）
 *   dropped —— 被整条剔除的帖子
 *   trimmed —— 被截取过正文的帖子数量
 *
 * @param {object[]} posts 已归一化的帖子
 * @param {string} school 目标学校
 */
export function filterBySchoolRelevance(posts, school) {
  const list = Array.isArray(posts) ? posts : [];
  const aliases = schoolAliases(school);
  if (aliases.length === 0) return { kept: list, dropped: [], trimmed: 0 };

  const kept = [];
  const dropped = [];
  let trimmed = 0;

  for (const p of list) {
    const title = String((p && p.title) || "");
    const body = String((p && p.plainExcerpt) || "");
    const titleHas = aliases.some((a) => title.includes(a));
    const bodyHas = aliases.some((a) => body.includes(a));

    if (!titleHas && !bodyHas) {
      dropped.push(p);
      continue;
    }

    // 标题未命中、只在正文顺带提一句：疑似多校盘点帖，做段落截取
    if (!titleHas && bodyHas) {
      const clipped = extractSchoolSentences(body, aliases);
      if (!clipped) {
        dropped.push(p);
        continue;
      }
      if (clipped !== body) {
        trimmed++;
        kept.push({ ...p, plainExcerpt: clipped, excerpt: clipped, relevanceNote: "已截取仅含所查学校的段落" });
        continue;
      }
    }

    // 标题本身是多校盘点：同样只保留相关段落
    if (isMultiSchoolRoundup(p, aliases)) {
      const clipped = extractSchoolSentences(body, aliases);
      if (!clipped) {
        dropped.push(p);
        continue;
      }
      trimmed++;
      kept.push({ ...p, plainExcerpt: clipped, excerpt: clipped, relevanceNote: "已截取仅含所查学校的段落" });
      continue;
    }

    kept.push(p);
  }

  return { kept, dropped, trimmed };
}
