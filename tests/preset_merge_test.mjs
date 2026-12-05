#!/usr/bin/env node
// 前端预置兜底合并逻辑单测：直接 eval app.js 中的纯函数（不依赖 DOM）。
'use strict'

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8')

// 抽取所需纯函数：canonUrl / dedupePosts / dedupeCitations / dedupeClaims / stripTags /
// mergeSchoolCards / collectLayerPosts / inLayer
function grab(name) {
  const re = new RegExp('(?:function|const)\\s+' + name + '\\b')
  const i = src.search(re)
  assert.ok(i >= 0, '找不到函数 ' + name)
  let depth = 0
  let started = false
  for (let j = i; j < src.length; j += 1) {
    const c = src[j]
    if (c === '{') { depth += 1; started = true }
    else if (c === '}') {
      depth -= 1
      if (started && depth === 0) return src.slice(i, j + 1)
    }
  }
  throw new Error('函数未闭合: ' + name)
}

const code = [
  'const URL = globalThis.URL',
  'const DIMENSIONS = [' +
    "['dorm','宿舍'],['canteen','食堂'],['career','就业'],['study','学习氛围'],['city','城市生活']" +
    '].map(([key,label]) => ({ key, label, keywords: [] }))',
  "const stripTags = (s) => String(s == null ? '' : s).replace(/<[^>]*>/g, '')",
  grab('canonUrl'),
  grab('dedupePosts'),
  grab('dedupeCitations'),
  grab('dedupeClaims'),
  grab('collectLayerPosts'),
  grab('inLayer'),
  grab('mergeSchoolCards'),
  'globalThis.__F = { mergeSchoolCards, collectLayerPosts, inLayer }',
].join('\n')

// stripTags 是纯函数，直接复用 app.js 中的定义
const shim = ''
const full = shim + code
new Function(full)()
const { mergeSchoolCards, collectLayerPosts } = globalThis.__F

let pass = 0
let fail = 0
function check(name, fn) {
  try { fn(); pass += 1; console.log('  PASS ' + name) }
  catch (err) { fail += 1; console.error('  FAIL ' + name + ' :: ' + (err && err.message)) }
}

// 构造「北大宿舍预置 13 条 + 实时仅 1 条」的场景
const presetPosts = Array.from({ length: 13 }, (_, i) => ({
  id: 'p' + i,
  title: '北京大学宿舍真实体验 ' + i,
  excerpt: '北京大学宿舍有空调，四人间。',
  url: 'https://www.zhihu.com/answer/p' + i,
  voteUpCount: 20 - i,
  commentCount: 2,
  editTime: Math.floor(Date.now() / 1000) - i * 86400,
  author: '知乎用户',
}))
const presetCard = {
  school: '北京大学',
  dimensions: {
    dorm: {
      key: 'dorm', label: '宿舍', count: 13, sufficient: true, mode: 'llm',
      claims: [{ text: '北京大学宿舍四人间有空调', citations: [{ url: presetPosts[0].url, author: '知乎用户' }] }],
      layers: {
        recent3m: { count: 13, posts: presetPosts.slice(0, 4) },
        within1y: { count: 9, posts: presetPosts.slice(4) },
        year: { count: 9, posts: presetPosts.slice(4) },
        older: { count: 0, posts: [] },
      },
      comments: [],
    },
  },
}
const liveCard = {
  school: '北京大学',
  dimensions: {
    dorm: {
      key: 'dorm', label: '宿舍', count: 1, sufficient: false, mode: 'insufficient',
      insufficientNote: '公开讨论不足，暂无可靠归纳',
      claims: [],
      layers: {
        recent3m: { count: 1, posts: [{
          id: 'live1', title: '北京大学宿舍新帖', excerpt: '北京大学宿舍有独卫',
          url: 'https://www.zhihu.com/answer/live1', editTime: Math.floor(Date.now() / 1000) - 3600,
        }] },
        within1y: { count: 0, posts: [] }, year: { count: 0, posts: [] }, older: { count: 0, posts: [] },
      },
      comments: [],
    },
  },
}

check('合并后宿舍维条数 >= 预置 13 条', () => {
  const merged = mergeSchoolCards(presetCard, liveCard)
  assert.equal(merged.dimensions.dorm.count >= 13, true, '实际 ' + merged.dimensions.dorm.count)
})
check('合并后包含实时新增帖（并集去重）', () => {
  const merged = mergeSchoolCards(presetCard, liveCard)
  const urls = collectLayerPosts(merged.dimensions.dorm).map((p) => p.url)
  assert.equal(urls.length, 14)
  assert.ok(urls.includes('https://www.zhihu.com/answer/live1'))
})
check('AI 归纳 claims 不因实时合并丢失', () => {
  const merged = mergeSchoolCards(presetCard, liveCard)
  assert.equal(merged.dimensions.dorm.claims.length, 1)
  assert.equal(merged.dimensions.dorm.mode, 'llm')
})
check('实时不足提示不再误标（合并后充分）', () => {
  const merged = mergeSchoolCards(presetCard, liveCard)
  assert.equal(merged.dimensions.dorm.insufficient, false)
})

console.log('\n预置兜底合并单测：PASS ' + pass + ' / FAIL ' + fail)
if (fail) process.exitCode = 1
