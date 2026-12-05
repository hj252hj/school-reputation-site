#!/usr/bin/env node
/**
 * 离线精修预置数据（零联网、零花费）：
 *   1. 对 presets.json 里每所学校的帖子套用线上同一套「学校相关性过滤 + 摘录锚定」；
 *   2. 对已内置的逐维 AI 结论重新过一遍同一套闸门（回链仍在、字面依据、不含别校名、
 *      属于所在维度、跨维度逐字去重、引用去重、条数上限）；
 *   3. 某维度一条不剩时，用同一套规则生成「原文摘录」，写明未经 AI 归纳。
 *
 * 不会调用 DeepSeek / 知乎接口，不改动任何已抓取帖子的标题、链接、作者、赞数。
 *
 * 用法：
 *   node scripts/refine_presets.mjs            # 写回 web/data/presets.json（留 .bak）
 *   node scripts/refine_presets.mjs --dry-run  # 只打印统计，不写文件
 */
'use strict'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DIMENSIONS,
  DIMENSION_KEYS,
  normalizeAndDedupe,
  filterBySchoolRelevance,
  classifyAndAggregateSchool,
  schoolAliases,
  findOtherSchools,
  verifyClaim,
  claimBelongsToDimension,
  dedupeCitations,
  dedupeClaimsAcrossDimensions,
  buildFallbackClaims,
  canonicalUrl,
  MAX_CLAIMS_PER_DIMENSION,
  text as T,
} from '../worker/src/core/index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PRESETS = path.join(ROOT, 'web', 'data', 'presets.json')
const DRY = process.argv.includes('--dry-run')

const API_TO_CORE = { dorm: 'dorm', canteen: 'food', career: 'career', study: 'study', city: 'city' }
const NOTICE_FALLBACK = '以下为原文摘录，未经 AI 归纳'
const NOTICE_INSUFFICIENT = '样本少于 3 条，数据不足，不做归纳'

function toRawItem(p) {
  return {
    ContentID: p.id || '',
    Title: p.title || '',
    ContentText: p.excerpt || '',
    Url: p.url || '',
    AuthorName: p.author || '',
    VoteUpCount: Number(p.voteUpCount || p.voteUp || 0),
    CommentCount: Number(p.commentCount || 0),
    EditTime: Number(p.editTime || 0),
    CommentInfoList: (p.comments || []).map((c) => ({ Content: c.content || '' })),
  }
}

const staticCitation = (x) => ({
  id: x.id || '',
  title: x.title || '',
  url: x.url || '',
  author: x.author || '知乎用户',
  editTime: x.editTime || 0,
  voteUp: x.voteUp || 0,
  commentCount: x.commentCount || 0,
})

function refineSchool(school, report) {
  const name = school.name
  const aliases = schoolAliases(name)
  const origPosts = school.posts || []
  const norm = normalizeAndDedupe(origPosts.map(toRawItem))
  const rel = filterBySchoolRelevance(norm, name)

  // 1) 帖子：用锚定后的摘录回写，保留原有元数据
  const origByKey = new Map()
  for (const p of origPosts) {
    if (p.id) origByKey.set('id:' + p.id, p)
    if (p.url) origByKey.set('u:' + canonicalUrl(p.url), p)
  }
  const keptNorm = new Map() // canonical url -> normalized kept post
  const newPosts = []
  for (const k of rel.kept) {
    const orig = origByKey.get('id:' + k.id) || origByKey.get('u:' + canonicalUrl(k.url))
    if (!orig) continue
    const clipped = !!k.relevanceNote
    const post = {
      ...orig,
      excerpt: k.plainExcerpt,
      comments: clipped ? [] : orig.comments || [],
    }
    if (k.relevanceNote) post.relevanceNote = k.relevanceNote
    else delete post.relevanceNote
    newPosts.push(post)
    keptNorm.set(canonicalUrl(k.url), k)
  }
  const keptUrlSet = new Set(newPosts.map((p) => canonicalUrl(p.url)))
  const replaceInDim = (list) =>
    (list || [])
      .filter((p) => keptUrlSet.has(canonicalUrl(p.url)))
      .map((p) => newPosts.find((n) => canonicalUrl(n.url) === canonicalUrl(p.url)) || p)

  const relStats = {
    originalCount: origPosts.length,
    dropped: rel.dropped.length,
    trimmed: rel.trimmed,
    titleOnly: rel.titleOnly,
  }
  school.rawPostCount = origPosts.length
  school.posts = newPosts
  school.postCount = newPosts.length
  school.relevance = relStats
  for (const d of Object.values(school.dimensions || {})) {
    d.posts = replaceInDim(d.posts)
    d.postCount = d.posts.length
  }

  // 2) 逐维 AI 结论：重新过闸门
  const ai = school.aiSummaries || {}
  const agg = classifyAndAggregateSchool({ school: name, rawPosts: rel.kept })
  const coreDims = {}
  const drop = { cited_post_dropped: 0, no_literal_support: 0, foreign_school: 0, off_dimension: 0, duplicate: 0, over_cap: 0 }
  let before = 0
  for (const [apiKey, coreKey] of Object.entries(API_TO_CORE)) {
    const claims = (ai[apiKey] && ai[apiKey].claims) || []
    before += claims.length
    const keep = []
    const seen = new Set()
    for (const c of claims) {
      const cits = (c.citations || []).filter((x) => x && x.url)
      const cited = cits.map((x) => keptNorm.get(canonicalUrl(x.url)))
      if (!cits.length || cited.some((x) => !x)) { drop.cited_post_dropped++; continue }
      const v = verifyClaim({ text: c.text, refs: cited.map((_, i) => i) }, cited)
      if (!v.ok) { drop.no_literal_support++; continue }
      if (findOtherSchools(c.text, aliases).length) { drop.foreign_school++; continue }
      if (!claimBelongsToDimension(c.text, coreKey)) { drop.off_dimension++; continue }
      const nk = T.normForCompare(c.text)
      if (seen.has(nk)) { drop.duplicate++; continue }
      seen.add(nk)
      keep.push({ text: c.text, citations: dedupeCitations(cits.map(staticCitation)) })
    }
    coreDims[coreKey] = { claims: keep }
  }
  const dupRemoved = dedupeClaimsAcrossDimensions(coreDims)
  for (const k of Object.keys(coreDims)) {
    if (coreDims[k].claims.length > MAX_CLAIMS_PER_DIMENSION) {
      drop.over_cap += coreDims[k].claims.length - MAX_CLAIMS_PER_DIMENSION
      coreDims[k].claims = coreDims[k].claims.slice(0, MAX_CLAIMS_PER_DIMENSION)
    }
  }

  // 3) 一条不剩的维度 → 同一套规则生成原文摘录
  const used = new Set()
  for (const k of DIMENSION_KEYS) for (const c of coreDims[k].claims) used.add(T.normForCompare(c.text))
  const out = {}
  const summary = {}
  for (const [apiKey, coreKey] of Object.entries(API_TO_CORE)) {
    const dim = agg.dimensions[coreKey]
    let claims = coreDims[coreKey].claims
    let mode = 'llm'
    let notice = ''
    if (!dim.sufficient) {
      mode = 'insufficient'
      notice = NOTICE_INSUFFICIENT
      claims = []
    } else if (claims.length === 0) {
      mode = 'fallback_rule'
      notice = NOTICE_FALLBACK
      claims = buildFallbackClaims(dim.posts.slice(0, 8), 3, DIMENSIONS[coreKey].keywords, used).map((c) => ({
        text: c.text,
        citations: dedupeCitations(c.citations.map(staticCitation)),
      }))
      for (const c of claims) used.add(T.normForCompare(c.text))
    }
    out[apiKey] = { mode, notice, claims }
    summary[apiKey] = { mode, claims: claims.length, posts: dim.count }
  }
  school.aiSummaries = out
  school.aiSummariesRefinedAt = new Date().toISOString()

  // 泄漏自检：所有保留下来的摘录里，不得再出现其他学校名
  let leaks = 0
  const leakSamples = []
  for (const p of newPosts) {
    const o = findOtherSchools(p.excerpt || '', aliases)
    if (o.length) { leaks++; if (leakSamples.length < 3) leakSamples.push(p.title + ' → ' + o.join('/')) }
  }
  for (const k of DIMENSION_KEYS) {
    for (const c of coreDims[k].claims) if (findOtherSchools(c.text, aliases).length) leaks++
  }

  report.push({
    school: name,
    ...relStats,
    kept: newPosts.length,
    claimsBefore: before,
    claimsAfter: Object.values(out).reduce((n, d) => n + d.claims.length, 0),
    crossDimDuplicatesRemoved: dupRemoved,
    dropReasons: drop,
    dims: summary,
    leaks,
    leakSamples,
  })
}

function main() {
  const doc = JSON.parse(fs.readFileSync(PRESETS, 'utf8'))
  const report = []
  for (const s of doc.schools || []) {
    if (s.status === 'ready') refineSchool(s, report)
  }
  doc.relevanceNote =
    '帖子摘录按所查学校名/别名锚定取段：含别校名的句子不展示；锚不到学校名的摘录只保留标题与原文链接；与学校无关的帖子已剔除。'
  doc.aiSummariesNote =
    '逐维 AI 归纳由 DeepSeek 离线生成并逐条通过回链/字面依据/维度相关性/跨校/去重闸门后静态内置；一条不剩的维度改为「原文摘录，未经 AI 归纳」。'
  for (const r of report) {
    console.log(
      r.school.padEnd(8, '　') +
        ` 帖子 ${r.originalCount}→${r.kept}（剔除${r.dropped} 截取${r.trimmed} 仅标题${r.titleOnly}）` +
        ` 结论 ${r.claimsBefore}→${r.claimsAfter} 跨维去重${r.crossDimDuplicatesRemoved} 泄漏${r.leaks}`
    )
  }
  const tot = report.reduce(
    (a, r) => ({
      posts0: a.posts0 + r.originalCount, posts1: a.posts1 + r.kept, dropped: a.dropped + r.dropped,
      trimmed: a.trimmed + r.trimmed, titleOnly: a.titleOnly + r.titleOnly,
      c0: a.c0 + r.claimsBefore, c1: a.c1 + r.claimsAfter, leaks: a.leaks + r.leaks,
    }),
    { posts0: 0, posts1: 0, dropped: 0, trimmed: 0, titleOnly: 0, c0: 0, c1: 0, leaks: 0 }
  )
  console.log('TOTAL_JSON ' + JSON.stringify(tot))
  console.log('DETAIL_JSON ' + JSON.stringify(report.map((r) => ({ school: r.school, drop: r.dropReasons, dims: r.dims, leakSamples: r.leakSamples }))))
  if (DRY) {
    console.log('--dry-run：未写文件。')
    return
  }
  const tmp = PRESETS + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  fs.copyFileSync(PRESETS, PRESETS + '.bak')
  fs.renameSync(tmp, PRESETS)
  console.log('已写回 ' + PRESETS)
}

main()
