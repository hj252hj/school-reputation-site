#!/usr/bin/env node
/**
 * 离线生成 10 所预置学校的「逐维 AI 归纳结论」并静态内置到 presets.json。
 *
 * 设计要点：
 *   - 复用 worker/src/engine-adapter.js + core/ 的同一套归纳与四道防编造回链校验，
 *     保证离线结论与线上实时结论口径完全一致（不是另写一套 simpler 逻辑）；
 *   - 每所学校一次 buildSchoolCard（内部 5 维各 1 次 DeepSeek 调用），
 *     10 校 × 5 维 = 50 次硬上限，无翻页、无循环重试；
 *   - 从 DeepSeek 响应 usage 精确累计 token 与实际花费；
 *   - 只有 mode === 'llm' 且逐条带真实回链的结论才写入；校验不过的维度保留
 *     原有「规则原文摘录」兜底，绝不写入未通过校验的内容；
 *   - 临时文件写入 + 原子替换 + .bak 备份；密钥只从 .env / 环境变量读取，绝不打印。
 *
 * 用法：
 *   node scripts/generate_ai_summaries.mjs              # 读 .env，联网真跑
 *   node scripts/generate_ai_summaries.mjs --dry-run    # 不联网，只做结构自检
 */
'use strict'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSchoolCard } from '../worker/src/engine-adapter.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PRESETS = path.join(ROOT, 'web', 'data', 'presets.json')
const DRY_RUN = process.argv.includes('--dry-run')

// 前端 API 维度键 → core 维度键
const API_TO_CORE = {
  dorm: 'dorm',
  canteen: 'food',
  career: 'career',
  study: 'study',
  city: 'city',
}

function loadEnv(p) {
  const out = {}
  if (!fs.existsSync(p)) return out
  for (const raw of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || !line.includes('=')) continue
    const i = line.indexOf('=')
    let v = line.slice(i + 1).trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    out[line.slice(0, i).trim()] = v
  }
  return out
}

const fileEnv = loadEnv(path.join(ROOT, '.env'))
const apiKey = (process.env.DEEPSEEK_API_KEY || fileEnv.DEEPSEEK_API_KEY || '').trim()

/* ------------------------------------------------------------ token / 花费统计 */

const usage = {
  calls: 0,
  okCalls: 0,
  promptTokens: 0,
  promptCacheHitTokens: 0,
  promptCacheMissTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
}

// 包装 fetch：clone 一份读 usage，原 response 留给 summarizer 读 text()
const instrumentedFetch = async (url, init) => {
  usage.calls += 1
  const res = await globalThis.fetch(url, init)
  try {
    const clone = res.clone()
    const data = await clone.json()
    if (res.ok && data && data.usage) {
      usage.okCalls += 1
      const u = data.usage
      const hit = Number(u.prompt_cache_hit_tokens || 0)
      const prompt = Number(u.prompt_tokens || 0)
      usage.promptTokens += prompt
      usage.promptCacheHitTokens += hit
      usage.promptCacheMissTokens += Number(u.prompt_cache_miss_tokens || (prompt - hit))
      usage.completionTokens += Number(u.completion_tokens || 0)
      usage.totalTokens += Number(u.total_tokens || 0)
    }
  } catch (_) {}
  return res
}

// DeepSeek deepseek-chat 官方标准定价（人民币/百万 tokens）
// 输入缓存命中 0.5 元/M、缓存未命中 2 元/M、输出 8 元/M
function costCny() {
  return (
    (usage.promptCacheHitTokens / 1e6) * 0.5 +
    (usage.promptCacheMissTokens / 1e6) * 2.0 +
    (usage.completionTokens / 1e6) * 8.0
  )
}

/** 预置帖子 → 知乎原始 Item 结构（交给 core 的 normalizePost 归一化） */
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

/** core 结论 → 前端静态内置格式（只保留展示必需字段） */
function toStaticClaims(coreDim) {
  if (!coreDim || coreDim.mode !== 'llm') return []
  return (coreDim.claims || [])
    .map((c) => ({
      text: c.text,
      citations: (c.citations || []).map((x) => ({
        id: x.id || '',
        title: x.title || '',
        url: x.url || '',
        author: x.author || '知乎用户',
        editTime: x.editTime || 0,
        voteUp: x.voteUp || 0,
        commentCount: x.commentCount || 0,
      })),
    }))
    .filter((c) => c.text && c.citations.length > 0 && c.citations.every((x) => x.url))
}

async function main() {
  const doc = JSON.parse(fs.readFileSync(PRESETS, 'utf8'))
  const schools = doc.schools || []
  const ready = schools.filter((s) => s.status === 'ready')
  console.log('预置学校：' + schools.length + ' 所，其中 ready ' + ready.length + ' 所')
  console.log('预计 DeepSeek 调用上限：' + (ready.length * 5) + ' 次（每校 5 维，无翻页无循环）')

  if (DRY_RUN) {
    console.log('--dry-run：不联网，仅做结构自检。')
    for (const s of ready) {
      const raw = (s.posts || []).map(toRawItem)
      console.log('  ' + s.name + '：' + raw.length + ' 条原帖，可转 ' + Object.keys(API_TO_CORE).length + ' 维')
    }
    return
  }

  if (!apiKey) {
    console.error('缺少 DEEPSEEK_API_KEY，未联网、未改动预置文件。')
    process.exit(1)
  }

  const llmConfig = {
    apiKey,
    endpoint: fileEnv.DEEPSEEK_ENDPOINT || 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-chat',
    fetchFn: instrumentedFetch,
    timeoutMs: 20000,
    maxPostsPerDimension: 8,
  }

  const report = []
  // 低并发 3：兼顾耗时与 DeepSeek 限流，避免 429 触发降级
  const CONCURRENCY = 3
  for (let i = 0; i < ready.length; i += CONCURRENCY) {
    const batch = ready.slice(i, i + CONCURRENCY)
    const results = await Promise.all(batch.map(async (school) => {
      const rawPosts = (school.posts || []).map(toRawItem)
      try {
        const card = await buildSchoolCard({
          school: school.name,
          rawPosts,
          llmConfig,
        })
        const summaries = {}
        const byDim = {}
        // card.dimensions 已是 HTTP API 维度键（dorm/canteen/career/study/city）
        for (const apiKeyDim of Object.keys(API_TO_CORE)) {
          const d = card.dimensions[apiKeyDim]
          const claims = toStaticClaims(d)
          summaries[apiKeyDim] = {
            mode: d && d.mode === 'llm' ? 'llm' : 'fallback_rule',
            claims,
          }
          byDim[apiKeyDim] = claims.length
        }
        return { school, summaries, byDim, error: null }
      } catch (err) {
        return { school, summaries: null, byDim: {}, error: err && err.message }
      }
    }))

    for (const r of results) {
      if (r.error || !r.summaries) {
        console.log('  ' + r.school.name + '：生成失败（' + (r.error || '未知') + '），保留原有摘录兜底')
        report.push({ school: r.school.name, status: 'failed', byDimension: {} })
        continue
      }
      r.school.aiSummaries = r.summaries
      r.school.aiSummariesGeneratedAt = new Date().toISOString()
      console.log('  ' + r.school.name + '：' + JSON.stringify(r.byDim))
      report.push({ school: r.school.name, status: 'ok', byDimension: r.byDim })
    }
  }

  doc.generatedAt = new Date().toISOString()
  doc.aiSummariesNote = '逐维 AI 归纳由 DeepSeek 离线生成，逐条通过四道防编造回链校验后静态内置；校验未通过的维度自动保留「规则原文摘录」。'

  const tmp = PRESETS + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  fs.copyFileSync(PRESETS, PRESETS + '.bak')
  fs.renameSync(tmp, PRESETS)

  console.log('\nUSAGE_JSON ' + JSON.stringify(usage))
  console.log('COST_CNY ' + costCny().toFixed(6))
  console.log('REPORT_JSON ' + JSON.stringify(report))
}

main().catch((err) => {
  console.error('离线归纳脚本异常：', err && err.stack ? err.stack : err)
  process.exit(1)
})
