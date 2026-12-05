// 核心引擎适配器：已合入赛马胜出实现（代码-DeepSeekFlash core/ 引擎）。
// 负责桥接 Worker HTTP 协议字段与 core/ 纯 ESM 引擎（五维归类、DeepSeek 归纳、
// 四道防编造回链校验、自动规则原文摘录降级、导师正面聚合、两校并排对比）。
import {
  buildSchoolCard as coreBuildSchoolCard,
  classifyAndAggregateSchool,
  classifyTimeLayer,
  normalizeAndDedupe,
  filterBySchoolRelevance,
  filterWithFallback,
  aggregateMentor as coreAggregateMentor,
  buildCompareCard as coreBuildCompareCard,
} from './core/index.js'

const CORE_TO_API_DIM = {
  dorm: 'dorm',
  food: 'canteen',
  career: 'career',
  study: 'study',
  city: 'city',
}

const API_DIM_ORDER = ['dorm', 'canteen', 'career', 'study', 'city']

function formatPostForApi(p) {
  const editTime = Number(p.editTime || 0)
  return {
    id: p.id,
    title: p.title,
    excerpt: p.plainExcerpt || p.excerpt || '',
    url: p.url,
    author: p.author || '知乎用户',
    voteUp: Number(p.voteUp || 0),
    voteUpCount: Number(p.voteUp || 0),
    commentCount: Number(p.commentCount || 0),
    editTime,
    date: editTime ? new Date(editTime * 1000).toISOString().slice(0, 10) : '',
    featuredComments: Array.isArray(p.featuredComments) ? p.featuredComments : [],
    commentNote: p.commentNote || '',
    relevanceNote: p.relevanceNote || '',
    comments: Array.isArray(p.featuredComments)
      ? p.featuredComments.map((c) => ({ content: c }))
      : [],
    source: p.source || 'zhihu_search',
  }
}

function adaptDimension(dim, fullPosts, nowSec) {
  // 使用全量去重排序后的帖子分时间层，保证 0 赞冷门帖一条不少地展示给前端
  const rawList = Array.isArray(fullPosts) && fullPosts.length >= (dim.posts || []).length
    ? fullPosts
    : (dim.posts || [])
  const buckets = { recent3m: [], within1y: [], older: [] }
  const allPosts = []
  for (const p of rawList) {
    const formatted = formatPostForApi(p)
    allPosts.push(formatted)
    const layerKey = classifyTimeLayer(p.editTime, nowSec)
    buckets[layerKey].push(formatted)
  }

  const makeLayer = (arr) => ({ count: arr.length, posts: arr })
  const within1y = makeLayer(buckets.within1y)
  const comments = allPosts
    .filter((p) => p.featuredComments.length > 0)
    .slice(0, 8)
    .map((p) => ({
      postId: p.id,
      items: p.featuredComments.map((content) => ({ content })),
      label: '平台精选，非按赞排序',
    }))

  return {
    key: CORE_TO_API_DIM[dim.key] || dim.key,
    label: dim.label,
    count: dim.count,
    sufficient: !!dim.sufficient,
    insufficient: !dim.sufficient,
    insufficientNote: dim.insufficientNote || '',
    mode: dim.mode,
    degraded: dim.degraded || null,
    notice: dim.notice || '',
    claims: (dim.claims || []).map((c) => ({
      text: c.text,
      citations: (c.citations || []).map((cit) => ({
        id: cit.id,
        title: cit.title,
        url: cit.url,
        author: cit.author || '知乎用户',
        editTime: cit.editTime || 0,
        voteUp: cit.voteUp || 0,
        commentCount: cit.commentCount || 0,
      })),
    })),
    timeBasis: dim.timeBasis || '按最后编辑时间分层',
    zeroVoteCount: dim.zeroVoteCount || 0,
    layers: {
      recent3m: makeLayer(buckets.recent3m),
      within1y,
      year: within1y,
      older: makeLayer(buckets.older),
    },
    comments,
  }
}

export async function buildSchoolCard(input = {}) {
  const { school, rawPosts, posts, nowSec = Math.floor(Date.now() / 1000), llmConfig } = input
  const sourceItems = Array.isArray(rawPosts) ? rawPosts : Array.isArray(posts) ? posts : []
  // 分档过滤：先查是否需放宽（按维判定在下面），再以严格口径过滤
  const strictCheck = filterWithFallback(normalizeAndDedupe(sourceItems), school)
  const needRelax = strictCheck.tier !== 'strict'
  const relevance = needRelax
    ? { ...filterBySchoolRelevance(normalizeAndDedupe(sourceItems), school, { relaxed: true }), tier: 'relaxed' }
    : { ...strictCheck, tier: 'strict' }
  const fullAgg = classifyAndAggregateSchool({ school, rawPosts: relevance.kept, nowSec })
  const coreCard = await coreBuildSchoolCard({
    school,
    rawPosts: relevance.kept,
    nowSec,
    llmConfig,
  })

  const dimensions = {}
  let anyLlm = false
  let anyDegraded = false
  for (const [coreKey, apiKey] of Object.entries(CORE_TO_API_DIM)) {
    const d = coreCard.dimensions[coreKey]
    if (!d) continue
    const fullDimPosts = fullAgg.dimensions[coreKey] ? fullAgg.dimensions[coreKey].posts : d.posts
    dimensions[apiKey] = adaptDimension(d, fullDimPosts, nowSec)
    // 分档提示：某维样本不足 3 条时如实标注「已放宽」，仍不足则标「公开讨论不足」
    if (dimensions[apiKey].count > 0 && dimensions[apiKey].count < 3) {
      dimensions[apiKey].insufficientNote = '该维度公开讨论较少，已放宽收录口径'
      dimensions[apiKey].notice = '该维度公开讨论较少，已放宽收录口径'
    } else if (dimensions[apiKey].count === 0) {
      dimensions[apiKey].insufficientNote = '公开讨论不足，暂无可靠归纳'
      dimensions[apiKey].notice = '公开讨论不足，暂无可靠归纳'
    }
    if (d.mode === 'llm') anyLlm = true
    if (d.degraded === 'llm') anyDegraded = true
  }

  return {
    school: coreCard.school,
    generatedAt: coreCard.generatedAt,
    dimensionOrder: API_DIM_ORDER.slice(),
    dimensions,
    totalPosts: coreCard.totalPosts,
    sufficientDimensions: coreCard.sufficientDimensions,
    dataMode: anyLlm ? 'ai' : 'excerpt',
    llmDegraded: anyDegraded,
    engineMeta: coreCard.meta,
    relevance: {
      tier: relevance.tier,
      dropped: relevance.dropped.length,
      trimmed: relevance.trimmed,
      titleOnly: relevance.titleOnly || 0,
      crossDimensionDuplicatesRemoved: (coreCard.meta && coreCard.meta.crossDimensionDuplicatesRemoved) || 0,
      note: relevanceNote(relevance),
    },
  }
}

/** 徽章/提示文案：只如实描述实际做过的处理，不宣称「已全部过滤」 */
function relevanceNote(r) {
  const parts = []
  if (r.dropped.length) parts.push('剔除与所查学校无关的帖子 ' + r.dropped.length + ' 条')
  if (r.trimmed) parts.push('摘录截取为只含所查学校的句子 ' + r.trimmed + ' 条')
  if (r.titleOnly) parts.push('无法锚定到所查学校的摘录 ' + r.titleOnly + ' 条改为仅显示标题与原文链接')
  if (r.tier === 'relaxed') parts.push('该维度公开讨论较少，已放宽收录口径（仅要求标题或正文含所查学校名/简称）')
  if (r.tier === 'insufficient') parts.push('公开讨论不足，暂无可靠归纳')
  return parts.length ? parts.join('；') : ''
}

function toCoreCardShape(apiCard) {
  if (!apiCard || !apiCard.dimensions) return apiCard
  if (apiCard.dimensions.food) return apiCard
  const dimensions = {}
  for (const [coreKey, apiKey] of Object.entries(CORE_TO_API_DIM)) {
    const d = apiCard.dimensions[apiKey]
    if (!d) continue
    dimensions[coreKey] = {
      ...d,
      key: coreKey,
      sufficient: d.sufficient !== undefined ? !!d.sufficient : !d.insufficient,
    }
  }
  return { school: apiCard.school || '', dimensions }
}

export function aggregateMentor(input = {}) {
  const { school, mentor, rawPosts, posts, nowSec } = input
  const sourceItems = Array.isArray(rawPosts) ? rawPosts : Array.isArray(posts) ? posts : []
  const res = coreAggregateMentor({
    school,
    mentor,
    rawPosts: sourceItems,
    nowSec,
  })
  return {
    school: res.school,
    mentor: res.mentor,
    generatedAt: res.generatedAt,
    note: res.note,
    disclaimer: res.disclaimer,
    notice: res.note + '；' + res.disclaimer,
    count: res.count,
    items: res.items.map(formatPostForApi),
    scoring: false,
    stats: res.meta,
  }
}

export function buildCompareCard(input = {}) {
  const { a, b, cards = [] } = input
  const cardA = toCoreCardShape(cards[0])
  const cardB = toCoreCardShape(cards[1])
  const coreCompare = coreBuildCompareCard({ cardA, cardB })

  const dimensions = {}
  for (const [coreKey, apiKey] of Object.entries(CORE_TO_API_DIM)) {
    const row = coreCompare.rows[coreKey]
    if (!row) continue
    dimensions[apiKey] = {
      key: apiKey,
      label: row.label,
      comparable: !!row.comparable,
      insufficient: !row.comparable,
      note: row.note || '',
      a: row.sideA,
      b: row.sideB,
      verdict: null,
    }
  }

  return {
    a: a || coreCompare.schoolA,
    b: b || coreCompare.schoolB,
    dimensionOrder: API_DIM_ORDER.slice(),
    dimensions,
    verdict: null,
    note: coreCompare.note,
  }
}
