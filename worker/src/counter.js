import { beijingDay } from './utils.js'

// 当日调用计数：北京时间 UTC+8 日界，跨日自动清零。
// 上限按知乎开放平台控制台实测额度（搜索 5000/天、热榜 100/天）留余量下调，
// 不设循环调用；DeepSeek 归纳按成本闸门单独限制。
// 说明：计数保存在单个 Worker 实例内存中，属于保守的本地护栏（实例冷启动会归零），
// 真正的额度兜底仍由知乎开放平台与 24 小时缓存承担。
export const LIMITS = {
  zhihuSearch: 4000, // 知乎搜索/天（控制台 5000，留 1000 余量）
  hotList: 80, // 热榜/天（控制台 100，留 20 余量）
  deepseek: 60, // DeepSeek 归纳/天（成本闸门，48 小时总花费控制在几元内）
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
      const limit = LIMITS[kind] || 0
      const b = bucket(kind)
      if (b.count >= limit) return false
      b.count += 1
      return true
    },
    peek(kind) {
      const b = bucket(kind)
      return { day: beijingDay(), count: b.count, limit: LIMITS[kind] || 0 }
    },
    // /api/status 脱敏快照：只有计数与配置布尔值，绝无密钥或片段
    snapshot() {
      const out = {}
      for (const kind of Object.keys(LIMITS)) out[kind] = this.peek(kind)
      return out
    },
  }
}
