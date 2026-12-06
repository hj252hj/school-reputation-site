// 知乎开放平台 HTTP 上游代理（对照 skill/zhihu/references/http-api.md 实测协议）。
// 鉴权头：Authorization: Bearer <env.ZHIHU_API_KEY> + X-Request-Timestamp（秒级）。
// 重试边界：仅网络错误/超时/5xx 重试 ≤2 次；401/403/429/配额耗尽 0 重试。
// Count=10 上限（zhihu_search 服务端硬上限），不翻页。

const ENDPOINTS = {
  zhihuSearch: 'https://developer.zhihu.com/api/v1/content/zhihu_search',
  globalSearch: 'https://developer.zhihu.com/api/v1/content/global_search',
  hotList: 'https://developer.zhihu.com/api/v1/content/hot_list',
}

const NO_RETRY_CODES = new Set([401, 403, 429, 402])
const NO_RETRY_BIZ = new Set([20001, 30001, 10001]) // 鉴权/限流/参数错误

export function createZhihuClient(options = {}) {
  const counter = options.counter
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const maxRetries = 2
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000

  async function request(kind, endpoint, params, keyLabel) {
    const upstreamKey = kind === 'hotList' ? 'hotList' : 'zhihuSearch'
    // 先校验密钥：未配置上游时不能白扣当日额度
    const token = options.apiKey || ''
    if (!token) {
      return {
        ok: false,
        error: { code: 'NO_UPSTREAM', message: '知乎上游未配置，前端回退预置数据' },
      }
    }
    if (counter && !(await counter.take(upstreamKey))) {
      return {
        ok: false,
        quota: true,
        error: { code: 'QUOTA', message: '当日调用额度已用尽，请等待次日或查看缓存' },
      }
    }
    const url = new URL(endpoint)
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
    }
    let lastError = null
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
      const timer = controller ? setTimeout(() => { try { controller.abort() } catch (_) {} }, timeoutMs) : null
      try {
        const response = await fetchImpl(url.toString(), {
          method: 'GET',
          headers: {
            Authorization: 'Bearer ' + token,
            'X-Request-Timestamp': String(Math.floor(Date.now() / 1000)),
            'Content-Type': 'application/json',
          },
          ...(controller ? { signal: controller.signal } : {}),
        })
        if (NO_RETRY_CODES.has(response.status)) {
          return {
            ok: false,
            quota: response.status === 429 || response.status === 402,
            error: { code: 'UPSTREAM_' + response.status, message: '上游鉴权/限流/配额错误，未重试' },
          }
        }
        // 5xx 可重试
        if (response.status >= 500) {
          lastError = { code: 'UPSTREAM_' + response.status, message: '上游 5xx' }
          if (attempt < maxRetries) continue
          return { ok: false, error: lastError }
        }
        if (!response.ok) {
          return { ok: false, error: { code: 'UPSTREAM_' + response.status, message: '上游拒绝' } }
        }
        // HTTP 200 内的业务错误码：一律 0 重试。
        // 只有明确的鉴权/限流/参数错误（NO_RETRY_BIZ）以外，旧逻辑仍会重试；
        // 但业务错误重试没有意义，只会白白消耗当日额度，故统一不重试。
        let body
        try {
          body = await response.json()
        } catch (_) {
          return { ok: false, error: { code: 'BAD_JSON', message: '上游响应非 JSON，未重试' } }
        }
        const biz = Number(body.Code ?? 0)
        if (biz !== 0) {
          return {
            ok: false,
            quota: biz === 30001,
            error: {
              code: 'BIZ_' + biz,
              message: body.Message || (NO_RETRY_BIZ.has(biz) ? '上游业务错误，未重试' : '上游业务错误'),
            },
          }
        }
        return { ok: true, data: body.Data || {}, keyLabel }
      } catch (err) {
        // 网络错误/超时：有限重试
        lastError = { code: err && err.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', message: '网络错误或超时' }
        if (attempt < maxRetries) continue
        return { ok: false, error: lastError }
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    return { ok: false, error: lastError || { code: 'UNKNOWN', message: '未知错误' } }
  }

  return {
    search(query, count = 10) {
      // Count 上限 10，绝不翻页
      const capped = Math.max(1, Math.min(10, Number(count) || 10))
      return request('zhihuSearch', ENDPOINTS.zhihuSearch, { Query: query, Count: capped }, query)
    },
    globalSearch(query, count = 10) {
      const capped = Math.max(1, Math.min(10, Number(count) || 10))
      return request('zhihuSearch', ENDPOINTS.globalSearch, { Query: query, Count: capped, SearchDB: 'all' }, query)
    },
    hot(limit = 20) {
      const capped = Math.max(1, Math.min(30, Number(limit) || 20))
      return request('hotList', ENDPOINTS.hotList, { Limit: capped }, '__hot__')
    },
  }
}
