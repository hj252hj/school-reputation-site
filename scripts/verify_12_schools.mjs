#!/usr/bin/env node
/**
 * 12 校通用查询抽测：本地零联网 + 可选线上验证。
 *   node scripts/verify_12_schools.mjs            # 本地 mock 上游，验证三档提示与无空白
 *   node scripts/verify_12_schools.mjs --live     # 线上真实接口抽测（只读 GET，不调 DeepSeek）
 */
'use strict'

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorker } from '../worker/src/index.js'
import { createCounter } from '../worker/src/counter.js'
import { createCache } from '../worker/src/store.js'
import { schoolAliases } from '../worker/src/core/index.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCHOOLS = [
  '安徽理工大学', '阜阳师范大学', '安徽师范大学', '郑州大学',
  '哈尔滨工业大学', '深圳大学', '南京邮电大学', '西安电子科技大学',
  '成都理工大学', '江西财经大学', '浙江传媒学院', '河南科技大学',
]

function loadEnv() {
  const out = {}
  const p = path.join(ROOT, '.env')
  if (!fs.existsSync(p)) return out
  for (const raw of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim()
  }
  return out
}

function mockFetch(logs) {
  return async (url) => {
    const u = new URL(url)
    logs.push(u.searchParams.get('Query') || '')
    // 冷门校故意让每个查询只返回 1 条含校名的真实结构帖，触发「放宽/不足」降级
    const q = u.searchParams.get('Query') || ''
    const school = q.split(/\s+/)[0]
    const items = [{
      ContentID: 'p' + logs.length,
      Title: school + ' 宿舍与学习生活真实体验',
      Url: 'https://www.zhihu.com/answer/' + logs.length,
      AuthorName: '知乎用户',
      VoteUpCount: 3,
      CommentCount: 1,
      EditTime: Math.floor(Date.now() / 1000) - 10 * 86400,
      ContentText: school + ' 的宿舍有空调，上床下桌；食堂饭菜价格亲民。',
      CommentInfoList: [{ Content: '平台精选评论内容' }],
    }]
    return new Response(JSON.stringify({ Code: 0, Data: { Items: items } }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }
}

async function main() {
  const live = process.argv.includes('--live')
  let worker
  if (live) {
    const envFile = loadEnv()
    const key = process.env.ZHIHU_API_KEY || envFile.ZHIHU_API_KEY || ''
    const workerUrl = process.env.WORKER_URL || 'https://school-reputation-worker.school-reputation-site.workers.dev'
    if (!key) {
      console.error('线上抽测需要 ZHIHU_API_KEY（从环境变量或 .env 读取）')
      process.exit(1)
    }
    worker = {
      async fetch(req) {
        const url = new URL(req.url)
        // 线上 Worker 的公开读接口无需鉴权；密钥仅用于本地日志确认来源，绝不发往线上。
        const r = await fetch(workerUrl + url.pathname + url.search)
        return r
      },
    }
  } else {
    worker = createWorker({
      env: { ZHIHU_API_KEY: 'local-test-placeholder', MOCK_MODE: 'false' },
      counter: createCounter(),
      cache: createCache({ caches: null }),
      fetchImpl: mockFetch([]),
    })
  }

  let ok = 0
  const failures = []
  for (const school of SCHOOLS) {
    const res = await worker.fetch(new Request('https://verify.local/api/school?q=' + encodeURIComponent(school)))
    const body = await res.json()
    const dims = body.dimensions || {}
    const keys = ['dorm', 'canteen', 'career', 'study', 'city']
    const missing = keys.filter((k) => !dims[k] || !(dims[k].count > 0 || dims[k].insufficient))
    const notes = keys.filter((k) => dims[k] && dims[k].insufficient).length
    const tiers = keys.map((k) => dims[k] && dims[k].insufficientNote).filter(Boolean)
    const okSchool = res.status === 200 && body.ok !== false && missing.length === 0 && Object.keys(dims).length >= 5
    if (okSchool) ok += 1
    else failures.push(school + '：缺维度 ' + missing.join(','))
    console.log(
      (okSchool ? 'PASS ' : 'FAIL ') + school +
      ' | 五维=' + Object.keys(dims).length +
      ' | 不足维度=' + notes +
      ' | 别名数=' + schoolAliases(school).length +
      ' | 来源=' + (body.meta && body.meta.source) +
      ' | 档位提示=' + (tiers.length ? tiers.join('/') : '充分')
    )
  }
  console.log('\n12 校抽测：' + ok + '/12 通过，失败 ' + failures.length)
  if (failures.length) {
    failures.forEach((f) => console.error('  ' + f))
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error('抽测异常：', err && err.message)
  process.exitCode = 1
})
