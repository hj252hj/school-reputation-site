/**
 * text.js —— 纯文本工具（零依赖，可直接跑在 Cloudflare Workers）
 *
 * 提供：HTML 剥离、比对用归一化、最长公共子串、n-gram 覆盖、数字抽取与中文数字换算。
 * 防编造校验（verifier.js）的全部底层算法都从这里取，便于单测覆盖。
 */

const HTML_TAG_RE = /<[^>]*>/g;
const ENTITY_MAP = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
};

/** 安全剥离 HTML 标签与常见实体，保留正文文字 */
export function stripHtml(input) {
  if (input === null || input === undefined) return "";
  let s = String(input).replace(HTML_TAG_RE, "");
  for (const [k, v] of Object.entries(ENTITY_MAP)) {
    s = s.split(k).join(v);
  }
  return s;
}

/** 摘要转纯文本：剥标签 + 压缩空白 */
export function toPlainText(input) {
  return stripHtml(input).replace(/\s+/g, " ").trim();
}

/**
 * 比对用归一化：剥标签、转小写、去掉所有标点/空白/emoji，
 * 只保留中文、英文、数字。返回空串表示无可比对内容。
 */
export function normForCompare(input) {
  return stripHtml(input)
    .toLowerCase()
    .replace(/[^一-龥a-z0-9]/g, "");
}

/** 最长公共子串长度（滚动数组 DP，O(n*m) 时间 / O(m) 空间） */
export function longestCommonSubstring(a, b) {
  if (!a || !b) return 0;
  if (a.length < b.length) {
    const t = a;
    a = b;
    b = t;
  }
  const m = b.length;
  let prev = new Uint16Array(m + 1);
  let cur = new Uint16Array(m + 1);
  let best = 0;
  for (let i = 1; i <= a.length; i++) {
    const ac = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      if (ac === b.charCodeAt(j - 1)) {
        const v = prev[j - 1] + 1;
        cur[j] = v;
        if (v > best) best = v;
      } else {
        cur[j] = 0;
      }
    }
    const t = prev;
    prev = cur;
    cur = t;
  }
  return best;
}

/** 取字符串的全部 n-gram 集合 */
export function ngrams(s, n) {
  const set = new Set();
  if (!s || s.length < n) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i + n <= s.length; i++) set.add(s.slice(i, i + n));
  return set;
}

/** 两个字符串共享的 n-gram 数量 */
export function countSharedNgrams(a, b, n) {
  const ga = ngrams(a, n);
  const gb = ngrams(b, n);
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit++;
  return hit;
}

/** a 的 n-gram 有多大比例出现在 b 中（0~1） */
export function ngramCoverage(a, b, n) {
  const ga = ngrams(a, n);
  if (!ga.size) return 0;
  const gb = ngrams(b, n);
  let hit = 0;
  for (const g of ga) if (gb.has(g)) hit++;
  return hit / ga.size;
}

/* ------------------------------------------------------------------ 数字 */

const FULLWIDTH_DIGIT_RE = /[０-９]/g;

function toHalfWidthDigits(s) {
  return String(s).replace(FULLWIDTH_DIGIT_RE, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
}

/** 抽取阿拉伯数字（含小数），已转半角 */
export function extractArabicNumbers(text) {
  const s = toHalfWidthDigits(text || "");
  const out = [];
  const re = /\d+(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(s)) !== null) out.push(m[0]);
  return out;
}

const CN_DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_UNITS = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 };

/** 中文数字转阿拉伯数字；无法识别返回 null */
export function cnToNumber(s) {
  if (!s) return null;
  let total = 0;
  let section = 0;
  let num = 0;
  let seen = false;
  for (const ch of s) {
    if (ch in CN_DIGITS) {
      num = CN_DIGITS[ch];
      seen = true;
    } else if (ch in CN_UNITS) {
      seen = true;
      const u = CN_UNITS[ch];
      if (u >= 10000) {
        section = (section + (num || 0)) * u;
        total += section;
        section = 0;
        num = 0;
      } else {
        if (num === 0 && u === 10) num = 1;
        section += num * u;
        num = 0;
      }
    } else {
      return null;
    }
  }
  return seen ? total + section + num : null;
}

// 只有后面跟着量词/单位时才当作「数量词」，避免把「一直」「一样」误判成数字
const QUANTITY_UNIT = "元|块钱|块|个|人|年|天|次|分钟|小时|月|层|间|门|种|所|名|位|条|倍|栋|楼|平米|平方米|万|千|分|%|％";
const CN_NUM_RE = new RegExp("([零〇一二两三四五六七八九十百千万亿]+)\\s*(" + QUANTITY_UNIT + ")", "g");

/** 抽取中文数量词（带单位），返回 [{raw, value, unit}] */
export function extractChineseNumbers(text) {
  const s = String(text || "");
  const out = [];
  CN_NUM_RE.lastIndex = 0;
  let m;
  while ((m = CN_NUM_RE.exec(s)) !== null) {
    out.push({ raw: m[1], value: cnToNumber(m[1]), unit: m[2] });
  }
  return out;
}
