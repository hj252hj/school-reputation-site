// Cloudflare Worker 入口：路由 / 24h 缓存 / 调用计数 / 上游代理 / 防编造核心引擎。
// 默认 mock=false、debug=false；密钥只从 env 读取；/api/status 不返回任何密钥或片段。
import { createCache } from './store.js'
import { createCounter } from './counter.js'
import { createQuotaCounter, createQuotaScope } from './quota.js'
import { createZhihuClient } from './zhihu.js'
import {
  buildSchoolCard,
  aggregateMentor,
  buildCompareCard,
} from './engine-adapter.js'
import {
  DIMENSION_QUERY_TERMS,
  queryPlan,
  mergeItems,
  schoolQueryVariants,
} from './search.js'
import { schoolAliases } from './core/index.js'
import { normalizeSchoolName } from './alias-normalize.js'

// 缓存版本号：口碑卡生成规则变更（摘录锚定/维度闸门等）时递增，使旧规则下的 24h 缓存立即失效
const CACHE_VER = 'v8:'

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': (env && env.ALLOWED_ORIGIN) || '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  }
}

function json(body, status = 200, env = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(env) },
  })
}

function mockEnabled(env) {
  // 默认关闭；只有显式设为 'true' 才启用，且 mock 也不编造真实帖子。
  return String(env.MOCK_MODE || 'false').toLowerCase() === 'true'
}

function responseMeta(hit, source, degraded) {
  return {
    source,
    cached: !!(hit && hit.ts > 0),
    stale: !!(hit && hit.stale),
    degraded: degraded || null,
    generatedAt: new Date().toISOString(),
  }
}

function stripInternal(card) {
  if (!card || typeof card !== 'object') return card
  const { _coreCard, ...publicFields } = card
  return publicFields
}

export function createWorker(options = {}) {
  const counter = options.counter || createCounter()
  const cache = options.cache || createCache(options.cacheOptions)
  const env = options.env || {}
  const zhihu = createZhihuClient({
    counter,
    apiKey: env.ZHIHU_API_KEY || '',
    fetchImpl: options.fetchImpl,
  })
  const llmRawFetch = options.llmFetchImpl || globalThis.fetch

  // DeepSeek 调用受每日计数硬上限保护，超限时 0 网络请求直接触发规则摘录降级
  const llmFetchWithQuota = async (url, init) => {
    if (!(await counter.take('deepseek'))) {
      return new Response(JSON.stringify({ error: { message: 'daily_deepseek_quota_exhausted' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return llmRawFetch(url, init)
  }

  function getLlmConfig() {
    return {
      apiKey: typeof env.DEEPSEEK_API_KEY === 'string' ? env.DEEPSEEK_API_KEY.trim() : '',
      endpoint: env.DEEPSEEK_ENDPOINT || 'https://api.deepseek.com/chat/completions',
      model: env.DEEPSEEK_MODEL || 'deepseek-chat',
      fetchFn: llmFetchWithQuota,
      timeoutMs: 15000,
    }
  }

  async function isQuotaExhausted(kind) {
    if (!counter || typeof counter.peek !== 'function') return false
    const p = await counter.peek(kind)
    return !!(p && p.limit > 0 && p.count >= p.limit)
  }

  // 双通道取数：站内为主，空结果或临时错误时切换全网通道重试一次。
  // 401/403/429/配额耗尽 0 重试，绝不循环调用。
  async function fetchChannel(query, channel) {
    return channel === 'global'
      ? zhihu.globalSearch(query, 10)
      : zhihu.search(query, 10)
  }

  async function fetchRawItems(query, channel = 'zhihu') {
    const r = await fetchChannel(query, channel)
    if (!r.ok) return r
    return { ok: true, items: r.data.Items || [] }
  }

  async function fetchWithRetry(query, channel = 'zhihu') {
    const first = await fetchRawItems(query, channel)
    if (first.ok && first.items.length) return { ...first, retried: false, switched: false }
    // 配额/鉴权硬错误不重试
    if (!first.ok && (first.quota || /UPSTREAM_401|UPSTREAM_403|UPSTREAM_429|BIZ_20001|BIZ_30001/.test(first.error && first.error.code))) {
      return first
    }
    const alt = channel === 'zhihu' ? 'global' : 'zhihu'
    const second = await fetchRawItems(query, alt)
    if (second.ok) return { ...second, retried: true, switched: true }
    // 两通道都失败：若首轮有空结果但无错误，如实返回空（上层走三档不足提示）
    return first.ok ? { ...first, retried: true, switched: true } : second
  }

  /**
   * 通用取帖子：多变体 × 维度词 × 双通道，合并去重。
   * 每维先按主词搜；若该维累计不足 3 条，再补同义词与别名变体。
   */
  async function collectSchoolPosts(school) {
    const aliases = schoolAliases(school)
    // 查询词一律用输入校名归一化后的全称；别名只用于锚定，绝不作为查询词。
    const queryName = normalizeSchoolName(school).fullName || school
    const primaryTerms = Object.values(DIMENSION_QUERY_TERMS).map((t) => t[0])
    const calls = []
    for (const term of primaryTerms) {
      calls.push({ query: queryName + ' ' + term, channel: 'zhihu' })
    }
    const results = await Promise.all(calls.map((c) => fetchWithRetry(c.query, c.channel)))
    const quotaErr = results.find((r) => !r.ok && r.quota)
    // 额度耗尽必须带上 quota 标志和真正的错误对象，否则 withCache 会误判成「上游异常」，
    // 前端看到的是「上游不可用」而不是「额度用尽」，对比页的降级判断也会跟着走错。
    if (quotaErr && results.every((r) => !r.ok || !r.items.length)) {
      return { ok: false, quota: true, error: quotaErr.error || { code: 'QUOTA', message: '当日调用额度已用尽' }, items: [] }
    }

    const dimItems = {}
    results.forEach((r, i) => {
      if (r.ok) dimItems[primaryTerms[i]] = mergeItems(dimItems[primaryTerms[i]] || [], r.items)
    })

    // 某维不足 3 条 → 补同义词 + 别名变体（双通道）
    const extra = []
    const terms = Object.values(DIMENSION_QUERY_TERMS)
    Object.keys(DIMENSION_QUERY_TERMS).forEach((dim, di) => {
      const term = primaryTerms[di]
      if ((dimItems[term] || []).length >= 3) return
      for (const syn of terms[di].slice(1, 3)) {
        extra.push({ dim, query: queryName + ' ' + syn, channel: 'zhihu' })
        if (aliases[1]) extra.push({ dim, query: queryName + ' ' + syn, channel: 'global' })
      }
    })
    if (extra.length) {
      // 硬上限 8 组（每组最多 2 通道），防止空结果场景下调用爆炸
      const more = await Promise.all(extra.slice(0, 8).map((c) => fetchWithRetry(c.query, c.channel)))
      more.forEach((r, i) => {
        if (r.ok) {
          const d = extra[i].dim
          dimItems[d] = mergeItems(dimItems[d] || [], r.items)
        }
      })
    }

    return {
      ok: results.some((r) => r.ok),
      items: mergeItems(...Object.values(dimItems)),
      retried: results.some((r) => r.retried),
      switched: results.some((r) => r.switched),
    }
  }

  async function withCache(key, kind, work, fallbackHint) {
    const hit = await cache.get(key)
    const quotaOut = await isQuotaExhausted(kind)

    // 命中未过期缓存：零上游调用、不消耗额度；若当日额度已用尽则显式标明 degraded=quota
    if (hit && !hit.stale) {
      if (quotaOut) {
        return {
          ok: true,
          value: hit.value,
          meta: responseMeta(hit, '额度用尽返缓存', 'quota'),
        }
      }
      return {
        ok: true,
        value: hit.value,
        meta: responseMeta(hit, '24小时缓存', null),
      }
    }

    // 额度已耗尽且存在过期缓存：直接返过期缓存，绝不发上游请求
    if (quotaOut && hit) {
      return {
        ok: true,
        value: hit.value,
        meta: responseMeta(hit, '额度用尽返缓存', 'quota'),
      }
    }

    const result = await work()
    if (result.ok) {
      const value = result.value
      // 请求级预算被截断时结果不完整：不写缓存，避免把残缺卡片存 24 小时，
      // 让后续单独查询也命中空结果。
      const truncated = typeof counter.truncated === 'function' && counter.truncated()
      if (!truncated) await cache.set(key, value)
      const src = value && value.llmDegraded ? '降级原文摘录' : '实时查询'
      const deg = value && value.llmDegraded ? 'llm' : truncated ? 'budget' : null
      return { ok: true, value, meta: responseMeta(null, src, deg) }
    }

    // 上游超限：优先返回已有缓存（含过期缓存），无缓存再提示前端回退预置数据
    if (result.quota) {
      if (hit) {
        return {
          ok: true,
          value: hit.value,
          meta: responseMeta(hit, '额度用尽返缓存', 'quota'),
        }
      }
      return {
        ok: false,
        value: { error: '当日额度用尽且无可用缓存，请回退预置数据', fallback: fallbackHint },
        meta: responseMeta(null, '额度用尽', 'quota'),
      }
    }

    // 其他上游错误：若有过期缓存也优先兜底，失败响应绝不写缓存
    if (hit) {
      return {
        ok: true,
        value: hit.value,
        meta: responseMeta(hit, '上游异常返缓存', 'upstream'),
      }
    }
    return {
      ok: false,
      value: { error: result.error ? result.error.message : '上游不可用', fallback: fallbackHint },
      meta: responseMeta(null, '上游不可用', 'upstream'),
    }
  }

  async function handleSchool(q) {
    const key = CACHE_VER + 'school:' + q
    return withCache(key, 'zhihuSearch', async () => {
      const r = await collectSchoolPosts(q)
      if (!r.ok) return r
      const card = await buildSchoolCard({
        school: q,
        rawPosts: r.items,
        llmConfig: getLlmConfig(),
      })
      card.retrieval = {
        variantsTried: schoolQueryVariants(q, schoolAliases(q)).length,
        dualChannel: true,
        retried: !!r.retried,
        switchedChannel: !!r.switched,
      }
      return { ok: true, value: card }
    }, 'presets.json')
  }

  async function handleMentor(q, m) {
    const key = CACHE_VER + 'mentor:' + q + ':' + m
    return withCache(key, 'zhihuSearch', async () => {
      const mentorQuery = /导师|教授|老师/.test(m) ? (q + ' ' + m) : (q + ' ' + m + ' 导师')
      const r = await fetchWithRetry(mentorQuery)
      if (!r.ok) return r
      return {
        ok: true,
        value: aggregateMentor({ school: q, mentor: m, rawPosts: r.items }),
      }
    }, 'presets.json')
  }

  async function handleCompare(a, b) {
    const key = CACHE_VER + 'compare:' + a + ':' + b
    return withCache(key, 'zhihuSearch', async () => {
      // 复用单校缓存与完整五维口碑卡，避免重复请求上游
      const [ra, rb] = await Promise.all([handleSchool(a), handleSchool(b)])
      if (!ra.ok) return { ok: false, quota: ra.meta && ra.meta.degraded === 'quota', error: { message: ra.value && ra.value.error } }
      if (!rb.ok) return { ok: false, quota: rb.meta && rb.meta.degraded === 'quota', error: { message: rb.value && rb.value.error } }
      return {
        ok: true,
        value: buildCompareCard({ a, b, cards: [ra.value, rb.value] }),
      }
    }, 'presets.json')
  }

  async function handleHot() {
    const key = 'hot:list'
    return withCache(key, 'hotList', async () => {
      const r = await zhihu.hot(20)
      if (!r.ok) return r
      const items = (r.data.Items || []).map((it) => ({
        title: String(it.Title || ''),
        url: String(it.Url || ''),
        summary: String(it.Summary || ''),
      }))
      return { ok: true, value: { items } }
    }, 'hot.json')
  }

  // 热榜议题站内检索：单条查询、Count=10、不翻页；结果只做归一化与去重，不编造内容。
  // 使用独立计数上限（zhihuSearch 共 4000/天），24 小时缓存避免重复消耗。
  async function handleSearch(query) {
    const key = CACHE_VER + 'search:' + query
    return withCache(key, 'zhihuSearch', async () => {
      const r = await fetchWithRetry(query)
      if (!r.ok) return r
      const seen = new Set()
      const items = []
      for (const it of r.items) {
        if (!it || !it.Url) continue
        const url = String(it.Url)
        if (seen.has(url)) continue
        seen.add(url)
        items.push({
          id: String(it.ContentID || ''),
          title: String(it.Title || ''),
          excerpt: String(it.ContentText || it.Headline || ''),
          url,
          author: String(it.AuthorName || '知乎用户'),
          voteUp: Number(it.VoteUpCount || 0),
          voteUpCount: Number(it.VoteUpCount || 0),
          commentCount: Number(it.CommentCount || 0),
          editTime: Number(it.EditTime || 0),
          date: Number(it.EditTime || 0) ? new Date(Number(it.EditTime) * 1000).toISOString().slice(0, 10) : '',
        })
      }
      return { ok: true, value: { query, items } }
    }, 'hot.json')
  }

  const respond = (body, status = 200) => json(body, status, env)

  return {
    async fetch(request) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: corsHeaders(env) })
      }
      const url = new URL(request.url)
      const path = url.pathname
      try {
        if (path === '/api/status') {
          return respond({
            ok: true,
            counters: await counter.snapshot(),
            cache: '24h + memory fallback',
            upstreamConfigured: !!env.ZHIHU_API_KEY,
            deepseekConfigured: !!env.DEEPSEEK_API_KEY,
            mockMode: mockEnabled(env),
            // 仅布尔值与计数，绝不返回密钥或片段
          })
        }
        if (path === '/api/school') {
          const q = (url.searchParams.get('q') || '').trim()
          if (!q) return respond({ error: '缺少 q 参数' }, 400)
          const norm = normalizeSchoolName(q)
          const r = await handleSchool(norm.fullName)
          return respond({
            ok: r.ok,
            ...stripInternal(r.value),
            school: norm.fullName,
            queryNormalization: {
              original: norm.original,
              fullName: norm.fullName,
              normalized: norm.normalized,
            },
            meta: r.meta,
          })
        }
        if (path === '/api/mentor') {
          const q = (url.searchParams.get('q') || '').trim()
          const m = (url.searchParams.get('m') || '').trim()
          if (!q || !m) return respond({ error: '缺少 q 或 m 参数' }, 400)
          const norm = normalizeSchoolName(q)
          const r = await handleMentor(norm.fullName, m)
          return respond({ ok: r.ok, ...r.value, school: norm.fullName, queryNormalization: { original: norm.original, fullName: norm.fullName, normalized: norm.normalized }, meta: r.meta })
        }
        if (path === '/api/compare') {
          const aIn = (url.searchParams.get('a') || '').trim()
          const bIn = (url.searchParams.get('b') || '').trim()
          if (!aIn || !bIn) return respond({ error: '缺少 a 或 b 参数' }, 400)
          const a = normalizeSchoolName(aIn).fullName
          const b = normalizeSchoolName(bIn).fullName
          const r = await handleCompare(a, b)
          return respond({ ok: r.ok, ...r.value, meta: r.meta })
        }
        if (path === '/api/hot') {
          const r = await handleHot()
          return respond({ ok: r.ok, ...r.value, meta: r.meta })
        }
        if (path === '/api/search') {
          const q = (url.searchParams.get('query') || url.searchParams.get('q') || '').trim()
          if (!q) return respond({ error: '缺少 query 参数' }, 400)
          const r = await handleSearch(q)
          return respond({ ok: r.ok, ...r.value, meta: r.meta })
        }
        return respond({ error: 'Not Found' }, 404)
      } catch (err) {
        // 顶层异常兜底：不回显堆栈或密钥，只给安全提示
        return respond(
          { ok: false, error: '服务暂时不可用，请回退预置数据', fallback: 'presets.json' },
          500
        )
      }
    },
  }
}

// 默认导出：模块级单例，跨请求复用同一份缓存。
// 计数优先走 Durable Object（跨 isolate 强一致，保证每日上限真正生效）；
// 未绑定 QUOTA 时退回内存计数器（本地测试 / 未配置绑定）。
// 若每次 fetch 都 createWorker()，24h 缓存会随请求归零失效。
const defaultCounter = createCounter()
const defaultCache = createCache()

// 每请求最多可能用掉的额度。受 Workers 免费计划单请求 50 个子请求的硬约束：
// 单校冷查询最多 26 次上游，加上配额与 LLM 调用仍有余量，所以定 26。
// 对比页要跑两所学校，共用这份预算时可能被截断——截断的结果不写缓存（见 withCache），
// 避免残缺卡片被存 24 小时、拖累后续单独查询。
// 预留上限只是封顶，请求结束会退还实际没用掉的部分，不会多花额度。
const QUOTA_BUDGETS = {
  zhihuSearch: 26,
  hotList: 2,
  // 五维各一次；summarizer 失败会重试（MAX_ATTEMPTS=2），留足重试余量，
  // 否则一次瞬时 5xx 就会把后面维度误判成「额度用尽」而静默降级。
  deepseek: 10,
}

// 内存计数器的 Promise 包装，接口与 DO 计数器一致。
// 同时实现 reserve/refund，供请求级作用域在 DO 故障时同样能本地池扣减。
const asAsyncCounter = (c) => ({
  async take(kind) {
    return c.take(kind)
  },
  async peek(kind) {
    return c.peek(kind)
  },
  async snapshot() {
    return c.snapshot()
  },
  async reserve(kind, n) {
    let granted = 0
    for (let i = 0; i < n; i++) {
      if (!c.take(kind)) break
      granted += 1
    }
    return { ok: granted > 0, granted, ...c.peek(kind) }
  },
  async refund(kind, n, day) {
    // 内存计数器实现 refund；没有时如实返回未退还，绝不假装成功
    if (typeof c.refund === 'function') return c.refund(kind, n, day)
    return { ok: false, refunded: 0 }
  },
})

export default {
  async fetch(request, env) {
    const memCounter = asAsyncCounter(defaultCounter)
    // 绑定 QUOTA 时用 DO 强一致计数；DO 故障时 createQuotaCounter 内部降级到 memCounter 兜底
    const base = env && env.QUOTA ? createQuotaCounter(env.QUOTA, { fallback: memCounter }) : memCounter
    // 请求级作用域：每类额度只预留一次，请求结束退还剩余，避免逐次打 DO 撑爆子请求上限
    const counter = createQuotaScope(base, QUOTA_BUDGETS)
    try {
      return await createWorker({ env, counter, cache: defaultCache }).fetch(request)
    } finally {
      await counter.finalize()
    }
  },
}

export { QuotaDurableObject } from './quota.js'
