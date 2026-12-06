import { beijingDay } from './utils.js'

// 当日调用计数：北京时间 UTC+8 日界，跨日自动清零。
// 上限按知乎开放平台控制台实测额度（搜索 5000/天、热榜 100/天）留余量下调，
// 不设循环调用；DeepSeek 归纳按成本闸门单独限制。
// 说明：生产环境默认走 Durable Object 强一致计数（quota.js），本文件的内存计数器
// 只作两种用途——本地测试，以及 DO 调用故障时的降级兜底（按 isolate 计，不完美但仍有上限）。
// 真正的额度兜底仍由知乎开放平台与 24 小时缓存承担。
export const LIMITS = {
  zhihuSearch: 4000, // 知乎搜索/天（控制台 5000，留 1000 余量）
  hotList: 80, // 热榜/天（控制台 100，留 20 余量）
  // DeepSeek 归纳/天：按「每天消费上限 5 元」折算。
  // DEVLOG 实测最坏单价 ¥0.00816/次（10 次 ¥0.0816），5 ÷ 0.00816 ≈ 612 次，取 600 留余量。
  deepseek: 600,
}

/** 取某类额度的每日上限（集中一处，方便按成本调整） */
export function limitFor(kind) {
  return LIMITS[kind] || 0
}

export function createCounter() {
  const memory = new Map()
  function bucket(kind) {
    const day = beijingDay()
    const key = day + '|' + kind
    if (!memory.has(key)) memory.set(key, { day, count: 0 })
    const b = memory.get(key)
    if (b.day !== day) {
      b.day = day
      b.count = 0
    }
    return b
  }
  return {
    take(kind) {
      const limit = limitFor(kind)
      const b = bucket(kind)
      if (b.count >= limit) return false
      b.count += 1
      return true
    },
    // 退还未使用的预留额度（请求级作用域预留后没花完的部分）。
    // 带 day 时做跨日保护：预留与退款不在同一天，直接跳过，避免抵消新一天计数。
    refund(kind, n, day) {
      const b = bucket(kind)
      if (day && day !== b.day) {
        return { ok: true, skipped: 'day_changed', refunded: 0, count: b.count, limit: limitFor(kind) }
      }
      const back = Math.min(Math.max(0, Number(n) || 0), b.count)
      b.count -= back
      return { ok: true, refunded: back, count: b.count, limit: limitFor(kind) }
    },
    peek(kind) {
      const b = bucket(kind)
      return { day: beijingDay(), count: b.count, limit: limitFor(kind) }
    },
    // /api/status 脱敏快照：只有计数与配置布尔值，绝无密钥或片段
    snapshot() {
      const out = {}
      for (const kind of Object.keys(LIMITS)) out[kind] = this.peek(kind)
      return out
    },
  }
}
