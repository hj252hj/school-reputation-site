#!/usr/bin/env node
// 本地真接口全流程联调脚本（查清华、查安徽师范大学、查导师、两校对比、热榜）
// 仅从项目根目录 .env 读取密钥，绝不打印密钥；记录 DeepSeek 实际 token 消耗与估算花费。
'use strict'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorker } from '../worker/src/index.js'
import { createCounter } from '../worker/src/counter.js'
import { createCache } from '../worker/src/store.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadEnv(filePath) {
  const out = {}
  if (!fs.existsSync(filePath)) return out
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const k = line.slice(0, eq).trim()
    let v = line.slice(eq + 1).trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1)
    }
    if (k) out[k] = v
  }
  return out
}

const fileEnv = loadEnv(path.join(ROOT, '.env'))
const env = {
  ZHIHU_API_KEY: process.env.ZHIHU_API_KEY || fileEnv.ZHIHU_API_KEY || '',
  DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || fileEnv.DEEPSEEK_API_KEY || '',
  MOCK_MODE: 'false',
}

if (!env.ZHIHU_API_KEY || !env.DEEPSEEK_API_KEY) {
  console.error('缺少 ZHIHU_API_KEY 或 DEEPSEEK_API_KEY，请检查 .env')
  process.exit(1)
}

const llmStats = {
  calls: 0,
  okCalls: 0,
  promptTokens: 0,
  promptCacheHitTokens: 0,
  promptCacheMissTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
}

const instrumentedLlmFetch = async (url, init) => {
  llmStats.calls += 1
  const res = await globalThis.fetch(url, init)
  const text = await res.text()
  if (res.ok) {
    llmStats.okCalls += 1
    try {
      const data = JSON.parse(text)
      const u = data.usage || {}
      llmStats.promptTokens += Number(u.prompt_tokens || 0)
      llmStats.promptCacheHitTokens += Number(u.prompt_cache_hit_tokens || 0)
      llmStats.promptCacheMissTokens += Number(u.prompt_cache_miss_tokens || (u.prompt_tokens || 0) - Number(u.prompt_cache_hit_tokens || 0))
      llmStats.completionTokens += Number(u.completion_tokens || 0)
      llmStats.totalTokens += Number(u.total_tokens || 0)
    } catch (_) {}
  }
  return new Response(text, { status: res.status, headers: res.headers })
}

const counter = createCounter()
const cache = createCache({ caches: null })
const worker = createWorker({
  env,
  counter,
  cache,
  llmFetchImpl: instrumentedLlmFetch,
})

async function getJson(pathname) {
  const res = await worker.fetch(new Request('[https://local.verify](https://local.verify)' + pathname))
  const body = await res.json()
  return { status: res.status, body }
}

function summarizeSchool(name, body) {
  const dims = body.dimensions || {}
  const summary = {}
  for (const [k, d] of Object.entries(dims)) {
    summary[k] = {
      count: d.count,
      sufficient: d.sufficient,
      mode: d.mode,
      claims: (d.claims || []).length,
      firstClaimUrl: d.claims && d.claims[0] && d.claims[0].citations && d.claims[0].citations[0] ? d.claims[0].citations[0].url : '',
    }
  }
  return { ok: body.ok, school: name, totalPosts: body.totalPosts, source: body.meta && body.meta.source, dims: summary }
}

async function main() {
  const r1 = await getJson('/api/school?q=' + encodeURIComponent('清华大学'))
  const r2 = await getJson('/api/school?q=' + encodeURIComponent('安徽师范大学'))
  const r3 = await getJson('/api/mentor?q=' + encodeURIComponent('清华大学') + '&m=' + encodeURIComponent('姚期智'))
  const r4 = await getJson('/api/compare?a=' + encodeURIComponent('清华大学') + '&b=' + encodeURIComponent('安徽师范大学'))
  const r5 = await getJson('/api/hot')

  // DeepSeek deepseek-chat 官方标准定价（人民币/百万 tokens）：
  // 输入（缓存命中）0.5 元/M，输入（缓存未命中）2 元/M，输出 8 元/M（保守按标准价估算）
  const costCny =
    (llmStats.promptCacheHitTokens / 1e6) * 0.5 +
    (llmStats.promptCacheMissTokens / 1e6) * 2.0 +
    (llmStats.completionTokens / 1e6) * 8.0

  const report = {
    schoolA: summarizeSchool('清华大学', r1.body),
    schoolB: summarizeSchool('安徽师范大学', r2.body),
    mentor: {
      ok: r3.body.ok,
      count: r3.body.count,
      scoring: r3.body.scoring,
      note: r3.body.note,
      firstUrl: r3.body.items && r3.body.items[0] ? r3.body.items[0].url : '',
    },
    compare: {
      ok: r4.body.ok,
      verdict: r4.body.verdict,
      source: r4.body.meta && r4.body.meta.source,
      comparableDims: Object.entries(r4.body.dimensions || {}).filter(([, v]) => v.comparable).map(([k]) => k),
    },
    hot: {
      ok: r5.body.ok,
      count: (r5.body.items || []).length,
    },
    counters: counter.snapshot(),
    deepseek: {
      ...llmStats,
      estimatedCostCny: Number(costCny.toFixed(6)),
    },
  }
  console.log(JSON.stringify(report, null, 2))
}

main().catch((err) => {
  console.error('联调脚本异常：', err && err.message)
  process.exit(1)
})
