// 跨实例强一致配额计数：Durable Object 单实例串行处理，保证多 isolate 下计数不分裂。
// 背景：Worker 内存计数器在每个 isolate 各存一份，线上实测同一时刻能读到 13/5 与 0/0 交替，
// 多实例会把每日上限成倍放大，无法做到「超了就停、不超支」。
import { beijingDay } from './utils.js'
import { LIMITS, limitFor } from './counter.js'

const STATE_KEY = 'quota'

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

/**
 * Durable Object：每天一份 { day, counts }，所有实例共用同一份。
 * 只暴露 take / peek / snapshot 三个操作，绝不回传任何密钥。
 */
export class QuotaDurableObject {
  constructor(state) {
    this.state = state
  }

  async load() {
    const day = beijingDay()
    const rec = (await this.state.storage.get(STATE_KEY)) || { day, counts: {} }
    // 跨日自动清零
    if (rec.day !== day) {
      rec.day = day
      rec.counts = {}
    }
    return rec
  }

  async fetch(request) {
    const url = new URL(request.url)
    const op = url.searchParams.get('op') || ''
    const kind = url.searchParams.get('kind') || ''
    const rec = await this.load()
    const limit = limitFor(kind)

    if (op === 'take') {
      const cur = Number(rec.counts[kind] || 0)
      // 达到上限后不再自增，返回 ok:false，调用方据此停调用
      if (limit <= 0 || cur >= limit) {
        return json({ ok: false, count: cur, limit, day: rec.day })
      }
      rec.counts[kind] = cur + 1
      await this.state.storage.put(STATE_KEY, rec)
      return json({ ok: true, count: rec.counts[kind], limit, day: rec.day })
    }

    // 一次预留 n 次额度：够则整笔扣减，不够则按剩余部分授予（部分授予）。
    // 必须允许部分授予，否则额度快用完时（剩余 < 单请求预算）会一次都用不上，
    // 白白浪费最后那几次调用。
    if (op === 'reserve') {
      const n = Math.max(0, Number(url.searchParams.get('n') || 0))
      const cur = Number(rec.counts[kind] || 0)
      const left = Math.max(0, limit - cur)
      const granted = Math.min(n, left)
      if (limit <= 0 || granted <= 0) {
        return json({ ok: false, count: cur, limit, day: rec.day, granted: 0 })
      }
      rec.counts[kind] = cur + granted
      await this.state.storage.put(STATE_KEY, rec)
      return json({ ok: true, count: rec.counts[kind], limit, day: rec.day, granted })
    }

    // 退还没真正用掉的预留额度，保证计数与真实调用一致。
    // 跨日保护：请求在 23:59:59 预留、00:00:01 结束退款时，day 已翻页，
    // 若照退会抵消新一天的计数，所以带 day 且不一致时直接跳过。
    if (op === 'refund') {
      const n = Math.max(0, Number(url.searchParams.get('n') || 0))
      const expectDay = url.searchParams.get('day') || ''
      if (expectDay && expectDay !== rec.day) {
        return json({ ok: true, skipped: 'day_changed', count: Number(rec.counts[kind] || 0), limit, day: rec.day, refunded: 0 })
      }
      const cur = Number(rec.counts[kind] || 0)
      rec.counts[kind] = Math.max(0, cur - n)
      await this.state.storage.put(STATE_KEY, rec)
      return json({ ok: true, count: rec.counts[kind], limit, day: rec.day, refunded: Math.min(n, cur) })
    }

    if (op === 'peek') {
      return json({ count: Number(rec.counts[kind] || 0), limit, day: rec.day })
    }

    if (op === 'snapshot') {
      const out = {}
      for (const k of Object.keys(LIMITS)) {
        out[k] = { day: rec.day, count: Number(rec.counts[k] || 0), limit: limitFor(k) }
      }
      return json(out)
    }

    return json({ error: 'unknown op' }, 400)
  }
}

/**
 * 客户端：与内存计数器同接口（take/peek/snapshot），但返回 Promise。
 * 调用方统一用 await，内存计数器返回值也能被 await 兼容。
 *
 * 容错：DO 调用失败不能把整个接口打成 500，也不能放任无限调用（那就超支了）。
 * 因此失败时降级到传入的内存计数器兜底：仍有上限（按 isolate 计，不完美但可控），
 * 站点不中断，同时打印一条告警便于排查。
 */
export function createQuotaCounter(namespace, options = {}) {
  const fallback = options.fallback || null
  const onError = options.onError || ((err) => console.warn('[quota] durable object 调用失败，降级内存计数：', err && err.message))

  const call = async (op, kind, extra = '') => {
    try {
      const stub = namespace.get(namespace.idFromName('global'))
      const qs = '?op=' + encodeURIComponent(op) + (kind ? '&kind=' + encodeURIComponent(kind) : '') + extra
      const res = await stub.fetch('https://quota/' + qs)
      if (!res || !res.ok) throw new Error('quota upstream status ' + (res && res.status))
      return await res.json()
    } catch (err) {
      onError(err)
      return null
    }
  }

  return {
    async take(kind) {
      const r = await call('take', kind)
      if (r) return r.ok === true
      // DO 不可用：降级内存计数，仍守住上限，绝不无条件放行
      if (fallback && typeof fallback.take === 'function') return fallback.take(kind)
      return false
    },
    async peek(kind) {
      const r = await call('peek', kind)
      if (r) return r
      if (fallback && typeof fallback.peek === 'function') return fallback.peek(kind)
      return { count: 0, limit: 0, day: '' }
    },
    async snapshot() {
      const r = await call('snapshot')
      if (r) return r
      if (fallback && typeof fallback.snapshot === 'function') return fallback.snapshot()
      return {}
    },
    // 一次性预留 n 次额度（一次请求只调一次 DO）。
    // 返回值带 backend 标记：额度实际扣在 DO 还是内存兜底上，退款必须退回同一处，
    // 否则「预留走内存兜底、退款时 DO 已恢复」会把没扣过的 DO 计数退下去。
    async reserve(kind, n) {
      const r = await call('reserve', kind, '&n=' + encodeURIComponent(n))
      if (r) return { ...r, backend: 'do' }
      if (fallback && typeof fallback.reserve === 'function') {
        const f = await fallback.reserve(kind, n)
        return { ...(f || { ok: false, granted: 0 }), backend: 'mem' }
      }
      return { ok: false, granted: 0, backend: 'none' }
    },
    // 退还未使用的预留额度；day 用于跨日保护（预留当天与退款当天不一致就不退），
    // backend 用于同后端退款，DO 故障时不改退到内存计数器。
    async refund(kind, n, day, backend) {
      if (backend === 'mem') {
        if (fallback && typeof fallback.refund === 'function') return fallback.refund(kind, n, day)
        return { ok: false, refunded: 0 }
      }
      if (backend === 'none') return { ok: false, refunded: 0 }
      const extra = '&n=' + encodeURIComponent(n) + (day ? '&day=' + encodeURIComponent(day) : '')
      const r = await call('refund', kind, extra)
      // 预留扣在 DO 上：DO 退款失败就宁可不退（计数偏保守，不会超支），绝不改退内存
      if (r) return r
      return { ok: false, refunded: 0 }
    },
  }
}

/**
 * 请求级配额作用域：把「每次调用打一次 DO」压成「每请求每类一次预留 + 一次退款」。
 *
 * 原因：Workers 免费计划单请求最多 50 个子请求。冷门校一次查询最多 26 次上游，
 * 若每次上游再各打一次 DO，合计 53 次会直接 500。改成本地池扣减后，
 * 一次冷查询只多 2~4 次 DO 调用，稳稳在 50 以内。
 *
 * 用法：每次请求新建一个作用域，用完调用 finalize() 退还未使用的额度。
 * 首次 take 才真正预留，缓存命中与 /api/status 一次 DO 都不打。
 */
export function createQuotaScope(base, budgets = {}) {
  const pools = new Map() // kind -> { left }
  const pending = new Map() // kind -> Promise

  const ensure = async (kind) => {
    if (pools.has(kind)) return pools.get(kind)
    if (pending.has(kind)) return pending.get(kind)
    const budget = Math.max(0, Number(budgets[kind] || 0))
    if (!budget) return null
    const p = (async () => {
      const r = await base.reserve(kind, budget)
      const pool = {
        left: r && r.ok ? Number(r.granted || 0) : 0,
        truncated: false,
        day: (r && r.day) || '',
        backend: (r && r.backend) || '',
      }
      pools.set(kind, pool)
      pending.delete(kind)
      return pool
    })()
    pending.set(kind, p)
    return p
  }

  return {
    async take(kind) {
      const pool = await ensure(kind)
      // 没给这类配预算：直接问底层（保持原有语义）
      if (!pool) return base.take(kind)
      if (pool.left <= 0) {
        pool.truncated = true
        return false
      }
      pool.left -= 1
      return true
    },
    peek(kind) {
      return base.peek(kind)
    },
    snapshot() {
      return base.snapshot()
    },
    // 本请求是否曾因「请求级预算不足」被截断（区别于当日总额度真的用尽）。
    // 被截断的结果不完整，不能当成完整卡片缓存 24 小时。
    truncated() {
      return [...pools.values()].some((p) => p.truncated === true)
    },
    // 请求结束：把每类没用掉的预留额度还回去，保证计数与真实调用一致。
    // 带上预留时的 day，跨日临界点的退款由后端跳过，不会抵消新一天的计数。
    async finalize() {
      await Promise.all(
        [...pools.entries()].map(([kind, pool]) =>
          pool.left > 0 ? base.refund(kind, pool.left, pool.day, pool.backend) : Promise.resolve()
        )
      )
      pools.clear()
    },
  }
}
