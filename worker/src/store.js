import { normalizeQuery } from './utils.js'

// 24h 缓存：Cloudflare Cache API（免费零绑定）+ 本地内存回退（Node 测试用）。
// 归纳结果随帖子数据一起缓存；失败响应一律不写缓存。
const TTL = 24 * 3600 * 1000

function memoryStore() {
  const map = new Map()
  return {
    get(key) {
      const row = map.get(key)
      if (!row) return null
      return { value: row.value, ts: row.ts, stale: Date.now() - row.ts > TTL }
    },
    set(key, value) {
      map.set(key, { value, ts: Date.now() })
    },
  }
}

export function createCache(options = {}) {
  const local = memoryStore()
  const cf =
    options.caches || (typeof globalThis.caches !== 'undefined' ? globalThis.caches : null)
  const prefix = options.prefix || 'https://school-reputation.local/cache/'

  const cfKey = (key) => new Request(prefix + key)

  return {
    async get(rawKey) {
      const key = normalizeQuery(rawKey)
      let fromCf = null
      if (cf && cf.default) {
        try {
          const hit = await cf.default.match(cfKey(key))
          if (hit) {
            const value = await hit.json()
            const ts = Number(hit.headers.get('x-cached-at') || 0)
            fromCf = { value, ts, stale: ts ? Date.now() - ts > TTL : false }
          }
        } catch (_) {
          fromCf = null
        }
      }
      const chosen = fromCf || local.get(key)
      return chosen ? { value: chosen.value, stale: !!chosen.stale, ts: chosen.ts } : null
    },
    async set(rawKey, value) {
      const key = normalizeQuery(rawKey)
      local.set(key, value)
      if (cf && cf.default) {
        try {
          await cf.default.put(
            cfKey(key),
            new Response(JSON.stringify(value), {
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'public, max-age=86400',
                'X-Cached-At': String(Date.now()),
              },
            })
          )
        } catch (_) {
          // Cache API 不可用：静默回退内存缓存
        }
      }
    },
  }
}
