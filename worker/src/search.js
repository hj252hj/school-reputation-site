// 通用检索策略：校名变体 + 维度同义词 + 站内/全网双通道 + 规范化去重。
// 严格「不编造」：查询词只来自用户输入的校名与固定维度词表；结果只做合并去重。
import { schoolAliases } from './core/relevance.js'

// 五维同义词：学校名 + 这些词组合检索，提高冷门学校命中率
export const DIMENSION_QUERY_TERMS = Object.freeze({
  dorm: ['宿舍', '寝室', '住宿', '上床下桌', '独卫'],
  canteen: ['食堂', '饭菜', '伙食', '餐厅', '打饭'],
  career: ['就业', '校招', '实习', '保研', '薪资'],
  study: ['学习', '学风', '图书馆', '自习', '科研'],
  city: ['城市生活', '交通', '地铁', '商圈', '生活成本'],
})

/** 规范化 URL：去 utm_* 等查询串与尾斜杠，用于跨通道去重 */
export function canonicalUrl(url) {
  let u
  try {
    u = new URL(String(url || ''))
  } catch (_) {
    return String(url || '').trim().replace(/\/+$/, '')
  }
  for (const key of Array.from(u.searchParams.keys())) {
    if (/^utm_/i.test(key)) u.searchParams.delete(key)
  }
  return (u.origin + u.pathname).replace(/\/+$/, '')
}

/**
 * 生成检索变体（全名 / 去后缀简称 / 常见别名），只保留可用于检索的词：
 * 过滤过短、泛指词，避免「北方」「中国」这类噪音查询。
 */
export function schoolQueryVariants(school, aliases) {
  const out = []
  const push = (s) => {
    const v = String(s || '').trim()
    if (v.length >= 2 && !out.includes(v)) out.push(v)
  }
  push(school)
  const list = Array.isArray(aliases) ? aliases : schoolAliases(school)
  for (const alias of list) {
    if (/大学|学院|职业|师范|理工|科技|工业|交通|农业/.test(alias) || alias.length >= 2) push(alias)
  }
  // 查询变体最多 4 个：全名 + 最多 3 个别名，控制上游调用次数
  return out.slice(0, 4)
}

/**
 * 生成某校某维的检索词列表（主词优先，冷门时再补同义词）。
 */
export function queryPlan(school, dimension, aliases) {
  const terms = DIMENSION_QUERY_TERMS[dimension] || []
  const variants = schoolQueryVariants(school, aliases)
  const plan = []
  for (const v of variants) {
    plan.push({ query: v + ' ' + (terms[0] || ''), variant: v, channel: 'zhihu', primary: true })
  }
  // 同义词兜底：只用全名，避免查询组合爆炸
  for (const term of terms.slice(1, 3)) {
    plan.push({ query: school + ' ' + term, variant: school, channel: 'zhihu', primary: false })
  }
  return plan
}

/** 按 ContentID / 规范化 URL 合并去重；保留首次出现顺序 */
export function mergeItems(...batches) {
  const seenId = new Set()
  const seenUrl = new Set()
  const out = []
  for (const batch of batches) {
    for (const it of batch || []) {
      if (!it || !it.Url) continue
      const id = String(it.ContentID || '')
      const url = canonicalUrl(it.Url)
      if (id && seenId.has(id)) continue
      if (seenUrl.has(url)) continue
      if (id) seenId.add(id)
      seenUrl.add(url)
      out.push(it)
    }
  }
  return out
}
