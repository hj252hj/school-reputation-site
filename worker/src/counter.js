import { beijingDay } from './utils.js'

// 当日调用计数：北京时间 UTC+8 日界，跨日自动清零；保守硬限额。
export const LIMITS = {
  zhihuSearch: 200, // 知乎搜索/天
  hotList: 20, // 热榜/天
  deepseek: 60, // DeepSeek 归纳/天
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
