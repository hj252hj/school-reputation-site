// core/summarizer.js —— DeepSeek 归纳调用（纯 ESM，零 Node 依赖）
// 失败一律返回结构化原因交给 verifier.js 降级，绝不抛未捕获异常，绝不回显 apiKey。

const DEFAULT_ENDPOINT = "https://api.deepseek.com/chat/completions";
const DEFAULT_MODEL = "deepseek-chat";
const MAX_ATTEMPTS = 2; // 超时/5xx/网络错误最多重试 1 次；4xx/鉴权/限流 0 重试

const SYSTEM_PROMPT = [
  "你是「择校口碑站」的口碑归纳器。你只能根据用户提供的帖子列表做归类复述，必须遵守：",
  "1. 只允许复述、归类帖子原文已有的内容；严禁新增原文没有的事实、数字、评价、推测或任何外部知识。",
  "2. 不打分、不排名、不做优劣判决；严禁使用「高赞评论」「综合评分」「排名第」等表述。",
  "3. 每条结论的 text 必须忠实复述原文，尽量沿用原文字词，不改写数字。",
  "4. refs 是结论依据的帖子 idx（从 0 开始的整数），必须真实对应，不得虚构。",
  '只输出严格 JSON，格式：{"claims":[{"text":"结论","refs":[0,1]}]}',
].join("\n");

function buildUserPrompt({ school, dimensionLabel, posts }) {
  const items = posts.map((p, idx) => ({
    idx,
    title: p.title,
    plainExcerpt: p.plainExcerpt,
    author: p.author,
    voteUp: p.voteUp,
    commentCount: p.commentCount,
    editTime: p.editTime,
  }));
  return `学校：${school}\n维度：${dimensionLabel}\n帖子列表（JSON）：\n${JSON.stringify(items)}`;
}

function parseClaims(content) {
  if (typeof content !== "string" || content.trim() === "") return null;
  let text = content.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.claims)) return null;
  return obj.claims
    .filter((c) => c && typeof c === "object" && typeof c.text === "string")
    .map((c) => ({ text: c.text, refs: Array.isArray(c.refs) ? c.refs : [] }));
}

export async function summarizeWithDeepSeek({
  school,
  dimensionKey,
  dimensionLabel,
  posts,
  apiKey,
  endpoint = DEFAULT_ENDPOINT,
  model = DEFAULT_MODEL,
  fetchFn = fetch,
  timeoutMs = 15000,
}) {
  const list = Array.isArray(posts) ? posts : [];
  const baseMeta = { model, endpoint, dimensionKey };
  if (list.length < 3) {
    return { ok: false, reason: "insufficient_data", claims: [], meta: { ...baseMeta, attempts: 0 } };
  }
  if (!apiKey) {
    return { ok: false, reason: "no_api_key", claims: [], meta: { ...baseMeta, attempts: 0 } };
  }
  const body = JSON.stringify({
    model,
    temperature: 0,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: buildUserPrompt({ school, dimensionLabel, posts: list }) },
    ],
  });
  let last = { reason: "network_error" };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchFn(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
        body,
        signal: controller.signal,
      });
    } catch (err) {
      last = { reason: err && err.name === "AbortError" ? "timeout" : "network_error" };
      if (attempt < MAX_ATTEMPTS) continue;
      break;
    } finally {
      clearTimeout(timer);
    }
    const status = Number(res && res.status);
    if (status === 200) {
      let data = null;
      try {
        data = typeof res.json === "function" ? await res.json() : null;
      } catch {
        data = null;
      }
      const content = data && data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : "";
      const claims = parseClaims(content);
      if (claims === null) {
        return { ok: false, reason: "invalid_json", claims: [], meta: { ...baseMeta, attempts: attempt } };
      }
      return { ok: true, reason: null, claims, meta: { ...baseMeta, attempts: attempt } };
    }
    if (status >= 500) {
      last = { reason: "http_5xx", status };
      if (attempt < MAX_ATTEMPTS) continue;
      break;
    }
    // 4xx（含 401 鉴权、429 限流）：0 重试，直接降级
    const reason = status === 401 ? "auth_failed" : status === 429 ? "rate_limited" : "http_error";
    return { ok: false, reason, status, claims: [], meta: { ...baseMeta, attempts: attempt } };
  }
  return { ok: false, ...last, claims: [], meta: { ...baseMeta, attempts: MAX_ATTEMPTS } };
}
