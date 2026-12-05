/**
 * summarizer.js —— DeepSeek 归纳（OpenAI 兼容接口）
 *
 * 设计原则（对应任务书硬约束）：
 *   1. 只把归一化后的帖子喂给模型，不注入任何外部先验知识；
 *   2. 输出严格 JSON { claims: [{ text, refs: [idx...] }] }，temperature=0；
 *   3. posts < 3 直接跳过，不调 LLM；
 *   4. 失败绝不死循环重试：4xx/401/429/JSON 解析失败 0 重试，
 *      超时/网络/5xx 最多 1 次重试，然后结构化降级；
 *   5. 任何路径都不抛未捕获异常，错误信息里绝不回显 apiKey。
 */

import { DIMENSIONS } from "./classifier.js";

export const DEFAULT_ENDPOINT = "https://api.deepseek.com/chat/completions";
export const DEFAULT_MODEL = "deepseek-chat";
export const MIN_POSTS_FOR_LLM = 3;

/** 失败原因枚举（交给 verifier 决定降级） */
export const FAIL_REASONS = Object.freeze({
  INSUFFICIENT_DATA: "insufficient_data",
  NO_API_KEY: "no_api_key",
  TIMEOUT: "timeout",
  NETWORK: "network_error",
  AUTH: "auth_error",
  RATE_LIMIT: "rate_limited",
  SERVER: "server_error",
  BAD_RESPONSE: "bad_response",
  PARSE: "json_parse_error",
  EMPTY_CLAIMS: "empty_claims",
  UNKNOWN: "unknown",
});

/** 敏感串打码：任何错误信息里出现 apiKey 一律替换 */
function scrub(message, apiKey) {
  let s = String(message == null ? "" : message);
  if (apiKey && apiKey.length >= 4) {
    s = s.split(apiKey).join("[REDACTED]");
  }
  // 兜底：任何 sk- 开头的长串也打码
  s = s.replace(/sk-[A-Za-z0-9_\-]{8,}/g, "[REDACTED]");
  return s.slice(0, 500);
}

/** 只保留送模型的字段，杜绝外部信息泄漏进 Prompt */
function toPromptPosts(posts) {
  return posts.map((p, idx) => ({
    idx,
    title: p.title || "",
    plainExcerpt: p.plainExcerpt || "",
    author: p.author || "",
    voteUp: Number(p.voteUp) || 0,
    commentCount: Number(p.commentCount) || 0,
    editTime: Number(p.editTime) || 0,
  }));
}

export function buildMessages({ school, dimensionKey, dimensionLabel, posts }) {
  const label = dimensionLabel || (DIMENSIONS[dimensionKey] && DIMENSIONS[dimensionKey].label) || dimensionKey;
  const promptPosts = toPromptPosts(posts);

  const system = [
    "你是择校口碑站的信息归纳器。",
    "你的唯一职责是：把用户给出的知乎帖子摘要归类复述成若干条结论。",
    "",
    "硬性规则（违反即视为失败）：",
    "1. 只能使用下面 <posts> 中出现的文字信息，严禁使用任何模型自带的先验知识或常识。",
    "2. 只做归类与复述，不打分、不评级、不排名、不比较院校优劣。",
    "3. 不得新增原文没有的事实、数字、人名、地名、时间。原文没提到的，一个字都不能编。",
    "4. 每条结论必须给出 refs（支持它的帖子 idx 数组，至少 1 个，取值范围 0 到 N-1）。",
    "5. 禁止使用「高赞评论」「综合评分」「排名第」等定性表述。",
    "6. 若帖子内容与该维度无关或信息量不足，宁可少写或不写，也不要凑数。",
    "7. 每条结论必须直接属于下面给定的「维度」（例如维度是「城市生活」就只写交通、周边、生活成本等，不要写食堂、宿舍）；跑题的内容一律不写。",
    "8. 只写所给「学校」本身的情况；帖子里提到的其他学校的内容一律不写，结论里也不要出现其他学校的名字。",
    "9. 每个维度最多给出 6 条结论，不同结论之间不得重复。",
    "",
    "只输出 JSON，格式严格为：",
    '{"claims":[{"text":"结论原文","refs":[0,1]}]}',
    "不要输出 markdown 代码块、解释或任何额外字段。",
  ].join("\n");

  const user = [
    "学校：" + (school || "未知"),
    "维度：" + label,
    "帖子总数：N=" + promptPosts.length,
    "",
    "<posts>",
    JSON.stringify(promptPosts, null, 1),
    "</posts>",
    "",
    "请基于以上帖子归纳该维度的口碑，严格按 JSON 输出。",
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/** 带超时的 fetch 包装；返回 {ok, status, text} 或抛 {kind:'timeout'|'network'} */
async function fetchWithTimeout(fetchFn, url, init, timeoutMs) {
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
      }
      const err = new Error("timeout");
      err.__kind = "timeout";
      reject(err);
    }, timeoutMs);
  });

  try {
    const opts = controller ? { ...init, signal: controller.signal } : init;
    const res = await Promise.race([fetchFn(url, opts), timeoutPromise]);
    const text = await Promise.race([res.text(), timeoutPromise]);
    return { ok: !!res.ok, status: Number(res.status) || 0, text };
  } catch (e) {
    const err = new Error(e && e.__kind === "timeout" ? "timeout" : "network");
    err.__kind = e && e.__kind === "timeout" ? "timeout" : "network";
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 从模型返回的 content 里抽取 JSON（容忍 ```json 包裹） */
export function extractJsonObject(content) {
  if (typeof content !== "string") return null;
  let s = content.trim();
  // 去掉 markdown 代码围栏
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1].trim();
  // 直接解析
  try {
    return JSON.parse(s);
  } catch {
    /* 继续尝试截取首个 {...} */
  }
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(s.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  return null;
}

/** 校验并清洗 claims 结构（不判真伪，真伪交给 verifier） */
function sanitizeClaims(obj, n) {
  if (!obj || typeof obj !== "object") return null;
  const raw = Array.isArray(obj.claims) ? obj.claims : null;
  if (!raw) return null;
  const claims = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const text = typeof c.text === "string" ? c.text.trim() : "";
    if (!text) continue;
    const refs = Array.isArray(c.refs)
      ? c.refs.filter((x) => Number.isInteger(x) && x >= 0 && x < n)
      : [];
    claims.push({ text, refs });
  }
  return claims;
}

/**
 * 调 DeepSeek 归纳某个维度。
 *
 * @returns {Promise<{
 *   ok: boolean, reason?: string, message?: string,
 *   claims: Array<{text:string, refs:number[]}>,
 *   attempts: number, model: string
 * }>}
 */
export async function summarizeWithDeepSeek({
  school,
  dimensionKey,
  dimensionLabel,
  posts,
  apiKey,
  endpoint = DEFAULT_ENDPOINT,
  model = DEFAULT_MODEL,
  fetchFn = typeof fetch !== "undefined" ? fetch : null,
  timeoutMs = 15000,
} = {}) {
  const list = Array.isArray(posts) ? posts : [];
  const meta = { attempts: 0, model };

  // 1) 样本不足：不调 LLM
  if (list.length < MIN_POSTS_FOR_LLM) {
    return { ok: false, reason: FAIL_REASONS.INSUFFICIENT_DATA, claims: [], ...meta };
  }
  // 2) 无 Key / 无 fetch：直接降级
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return { ok: false, reason: FAIL_REASONS.NO_API_KEY, claims: [], ...meta };
  }
  if (typeof fetchFn !== "function") {
    return { ok: false, reason: FAIL_REASONS.NETWORK, message: "fetch unavailable", claims: [], ...meta };
  }

  const messages = buildMessages({ school, dimensionKey, dimensionLabel, posts: list });
  const body = JSON.stringify({
    model,
    messages,
    temperature: 0,
    response_format: { type: "json_object" },
    stream: false,
  });

  // 最多 2 次尝试（首次 + 1 次重试），只对 timeout/network/5xx 重试
  const MAX_ATTEMPTS = 2;
  let lastReason = FAIL_REASONS.UNKNOWN;
  let lastMessage = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    meta.attempts = attempt;
    let result;
    try {
      result = await fetchWithTimeout(
        fetchFn,
        endpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + apiKey,
          },
          body,
        },
        timeoutMs
      );
    } catch (e) {
      // 超时 / 网络错误：允许 1 次重试
      lastReason = e && e.__kind === "timeout" ? FAIL_REASONS.TIMEOUT : FAIL_REASONS.NETWORK;
      lastMessage = e && e.__kind === "timeout" ? "request timeout" : "network error";
      if (attempt < MAX_ATTEMPTS) continue;
      return { ok: false, reason: lastReason, message: lastMessage, claims: [], ...meta };
    }

    // HTTP 状态分层
    if (!result.ok) {
      const st = result.status;
      if (st === 401 || st === 403) {
        return { ok: false, reason: FAIL_REASONS.AUTH, message: "http " + st, claims: [], ...meta };
      }
      if (st === 429) {
        return { ok: false, reason: FAIL_REASONS.RATE_LIMIT, message: "http 429", claims: [], ...meta };
      }
      if (st >= 500) {
        lastReason = FAIL_REASONS.SERVER;
        lastMessage = "http " + st;
        if (attempt < MAX_ATTEMPTS) continue; // 5xx 允许 1 次重试
        return { ok: false, reason: lastReason, message: lastMessage, claims: [], ...meta };
      }
      // 其他 4xx：不重试
      return { ok: false, reason: FAIL_REASONS.BAD_RESPONSE, message: "http " + st, claims: [], ...meta };
    }

    // 解析响应体
    let payload;
    try {
      payload = JSON.parse(result.text);
    } catch {
      return { ok: false, reason: FAIL_REASONS.PARSE, message: "response not json", claims: [], ...meta };
    }

    const content =
      payload &&
      payload.choices &&
      payload.choices[0] &&
      payload.choices[0].message &&
      payload.choices[0].message.content;
    const obj = extractJsonObject(content);
    if (!obj) {
      return { ok: false, reason: FAIL_REASONS.PARSE, message: "content not json", claims: [], ...meta };
    }

    const claims = sanitizeClaims(obj, list.length);
    if (!claims) {
      return { ok: false, reason: FAIL_REASONS.PARSE, message: "claims shape invalid", claims: [], ...meta };
    }
    if (claims.length === 0) {
      return { ok: false, reason: FAIL_REASONS.EMPTY_CLAIMS, claims: [], ...meta };
    }
    return { ok: true, claims, ...meta };
  }

  return {
    ok: false,
    reason: lastReason,
    message: scrub(lastMessage, apiKey),
    claims: [],
    ...meta,
  };
}
