// Cloudflare Worker 入口：路由 / 24h 缓存 / 调用计数 / 上游代理 / 防编造核心引擎。
// 默认 mock=false、debug=false；密钥只从 env 读取；/api/status 不返回任何密钥或片段。
import { createCache } from './store.js'
import { createCounter } from './counter.js'
import { createZhihuClient } from './zhihu.js'
import {
  buildSchoolCard,
  aggregateMentor,
  buildCompareCard,
} from './engine-adapter.js'

// 缓存版本号：口碑卡生成规则变更（摘录锚定/维度闸门等）时递增，使旧规则下的 24h 缓存立即失效
const CACHE_VER = 'v3:'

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
    if (!counter.take('deepseek')) {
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

  function isQuotaExhausted(kind) {
    if (!counter || typeof counter.peek !== 'function') return false
    const p = counter.peek(kind)
    return !!(p && p.limit > 0 && p.count >= p.limit)
  }

  async function fetchRawItems(query) {
    const result = await zhihu.search(query, 10)
    if (!result.ok) return result
    return { ok: true, items: result.data.Items || [] }
  }

  async function withCache(key, kind, work, fallbackHint) {
    const hit = await cache.get(key)
    const quotaOut = isQuotaExhausted(kind)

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
      await cache.set(key, value)
      const src = value && value.llmDegraded ? '降级原文摘录' : '实时查询'
      const deg = value && value.llmDegraded ? 'llm' : null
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
      const topics = ['宿舍', '食堂', '就业', '学习氛围', '城市生活']
      const rawPosts = []
      let firstError = null
      for (const topic of topics) {
        const r = await fetchRawItems(q + ' ' + topic)
        if (!r.ok) {
          if (r.quota) {
            if (rawPosts.length === 0) return r
            break
          }
          if (!firstError) firstError = r
          continue
        }
        rawPosts.push(...r.items)
      }
      if (rawPosts.length === 0 && firstError) return firstError
      const card = await buildSchoolCard({
        school: q,
        rawPosts,
        llmConfig: getLlmConfig(),
      })
      return { ok: true, value: card }
    }, 'presets.json')
  }

  async function handleMentor(q, m) {
    const key = CACHE_VER + 'mentor:' + q + ':' + m
    return withCache(key, 'zhihuSearch', async () => {
      const mentorQuery = /导师|教授|老师/.test(m) ? (q + ' ' + m) : (q + ' ' + m + ' 导师')
      const r = await fetchRawItems(mentorQuery)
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
      const r = await fetchRawItems(query)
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
            counters: counter.snapshot(),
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
          const r = await handleSchool(q)
          return respond({ ok: r.ok, ...stripInternal(r.value), meta: r.meta })
        }
        if (path === '/api/mentor') {
          const q = (url.searchParams.get('q') || '').trim()
          const m = (url.searchParams.get('m') || '').trim()
          if (!q || !m) return respond({ error: '缺少 q 或 m 参数' }, 400)
          const r = await handleMentor(q, m)
          return respond({ ok: r.ok, ...r.value, meta: r.meta })
        }
        if (path === '/api/compare') {
          const a = (url.searchParams.get('a') || '').trim()
          const b = (url.searchParams.get('b') || '').trim()
          if (!a || !b) return respond({ error: '缺少 a 或 b 参数' }, 400)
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

export default {
  fetch(request, env) {
    return createWorker({ env }).fetch(request)
  },
}
