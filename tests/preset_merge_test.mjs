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
  grab('safeUrl'),
  grab('claimNearKey'),
  grab('claimNearDup'),
  grab('canonUrl'),
  grab('dedupePosts'),
  grab('dedupeCitations'),
  grab('dedupeClaims'),
  grab('collectLayerPosts'),
  grab('inLayer'),
  grab('mergeSchoolCards'),
  'globalThis.__F = { mergeSchoolCards, collectLayerPosts, inLayer, safeUrl, dedupeClaims }',
].join('\n')

// stripTags 是纯函数，直接复用 app.js 中的定义
const shim = ''
const full = shim + code
new Function(full)()
const { mergeSchoolCards, collectLayerPosts, safeUrl, dedupeClaims } = globalThis.__F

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

check('safeUrl 只放行 https 外链，拒绝 http:// 与 javascript: 伪协议', () => {
  assert.equal(safeUrl('https://www.zhihu.com/answer/1'), 'https://www.zhihu.com/answer/1')
  assert.equal(safeUrl('http://www.zhihu.com/answer/1'), '')
  assert.equal(safeUrl('javascript:alert(1)'), '')
  assert.equal(safeUrl('//evil.test/x'), '')
})

check('dedupeClaims 按 10 字连续片段拦住同一句的改写（清华食堂/宿舍真实样本）', () => {
  const t1 = '有帖子提到清华食堂物美价廉、食堂很大，不会出现坐不下的情况，且多年没怎么涨价，并推荐紫荆的川菜'
  const t2 = '有帖子提到清华食堂物美价廉，食堂很大，不会出现坐不下的情况，美食品种非常多，且多年没怎么涨价'
  const out = dedupeClaims([
    { text: t1, citations: [{ url: 'https://www.zhihu.com/a/1' }] },
    { text: t2, citations: [{ url: 'https://www.zhihu.com/a/2' }] },
  ])
  assert.equal(out.length, 1)
  const t3 = '清华食堂物美价廉，食堂很大，菜品多，且多年没怎么涨价。'
  const t4 = '清华食堂物美价廉，食堂很大，美食品种非常多，且多年没怎么涨价。'
  assert.equal(dedupeClaims([
    { text: t3, citations: [{ url: 'https://www.zhihu.com/a/3' }] },
    { text: t4, citations: [{ url: 'https://www.zhihu.com/a/4' }] },
  ]).length, 1, '主人点名的清华食堂对（LCS=11）应被拦住')

  const unrelated = dedupeClaims([
    { text: '清华宿舍有电梯', citations: [] },
    { text: '食堂饭菜价格实惠', citations: [] },
  ])
  assert.equal(unrelated.length, 2, '无关结论不应被误杀')
})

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

// ---- 简称归一：真跑 openSchool，简称与全称的渲染结果必须一致 ----
// 背景（线上实测 2026-12-06）：「安师大」12/17/18/13/6 且城市生活无 AI 归纳；全称 19/21/19/20/7 五维都有归纳。
// 根因是 openSchool 用用户原输入匹配预置，简称匹配不到「安徽师范大学」。
// 这里不联网：预置用真实 presets.json，Worker 响应用固定夹具（条数取线上实测的 12/17/18/13/6）。
const REAL_PRESETS = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/data/presets.json'), 'utf8'))
const LIVE_COUNTS = { dorm: 12, canteen: 17, career: 18, study: 13, city: 6 }

function liveFixture(inputName) {
  const dims = {}
  for (const [key, n] of Object.entries(LIVE_COUNTS)) {
    const posts = Array.from({ length: n }, (_, i) => ({
      id: 'live-' + key + '-' + i,
      title: '安徽师范大学' + key + '实时帖 ' + i,
      excerpt: '安徽师范大学' + key + '相关内容。',
      url: 'https://www.zhihu.com/answer/live-' + key + '-' + i,
      editTime: Math.floor(Date.now() / 1000) - (10 + i) * 86400,
      voteUpCount: 30 - i,
      commentCount: 1,
      author: '知乎用户',
    }))
    const first = posts.slice(0, 4)
    const rest = posts.slice(4)
    dims[key] = {
      key, label: key, count: n, sufficient: n >= 3, insufficient: n < 3, mode: 'llm',
      claims: [{ text: '安徽师范大学' + key + '实时结论', citations: [{ url: posts[0].url, author: '知乎用户' }] }],
      layers: {
        recent3m: { count: first.length, posts: first },
        within1y: { count: rest.length, posts: rest },
        year: { count: rest.length, posts: rest },
        older: { count: 0, posts: [] },
      },
      comments: [],
    }
  }
  return {
    ok: true,
    school: '安徽师范大学',
    dimensions: dims,
    queryNormalization: { original: inputName, fullName: '安徽师范大学', normalized: inputName !== '安徽师范大学' },
    meta: { source: '24小时缓存', cached: true, stale: false, degraded: null },
  }
}

async function runOpenSchool(inputName, workerUp = true) {
  // 极简 DOM：只实现 openSchool/renderSchool 用到的部分
  const elements = new Map()
  const mkEl = () => ({
    innerHTML: '', textContent: '', dataset: {}, value: '',
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
  })
  const doc = {
    querySelector(sel) { if (!elements.has(sel)) elements.set(sel, mkEl()); return elements.get(sel) },
    querySelectorAll() { return [] },
  }
  const saved = { window: globalThis.window, document: globalThis.document, location: globalThis.location, fetch: globalThis.fetch }
  globalThis.window = { APP_CONFIG: { API_BASE: 'https://worker.example/api', MOCK: false, DEBUG: false }, scrollTo() {} }
  globalThis.document = doc
  globalThis.location = { href: 'https://pages.example/school-reputation-site/index.html' }
  const payload = liveFixture(inputName)
  globalThis.fetch = async (url) => {
    if (workerUp && String(url).includes('/api/school')) return { ok: true, status: 200, json: async () => payload }
    throw new Error('测试不允许联网 / Worker 不可用: ' + url)
  }
  const appSrc = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8')
  // 截到「导师参考」分节之前，跳过文件末尾会自动执行的 init()
  const cut = appSrc.indexOf('/* ------------------------------------------------ 导师参考')
  assert.ok(cut > 0, '找不到「导师参考」分节标记')
  let api
  try {
    api = new Function('presets', appSrc.slice(0, cut) + '\nstate.presets = presets\nreturn { openSchool, state }')(REAL_PRESETS)
    await api.openSchool(inputName)
  } finally {
    Object.assign(globalThis, saved)
  }
  return {
    tabsHtml: elements.get('#tabs') ? elements.get('#tabs').innerHTML : '',
    contentHtml: elements.get('#school-content') ? elements.get('#school-content').innerHTML : '',
    metaHtml: elements.get('#school-meta') ? elements.get('#school-meta').innerHTML : '',
    tipsHtml: elements.get('#school-tips') ? elements.get('#school-tips').innerHTML : '',
  }
}

function tabCounts(html) {
  return Array.from(html.matchAll(/data-dim="([a-z]+)">[^（]*（(\d+)）/g)).map((m) => m[1] + '=' + m[2]).join(' ')
}

async function checkAsync(name, fn) {
  try { await fn(); pass += 1; console.log('  PASS ' + name) } catch (err) { fail += 1; console.error('  FAIL ' + name + ' :: ' + (err && err.message)) }
}

await checkAsync('真实 openSchool：简称「安师大」与全称五维条数完全一致', async () => {
  const viaAlias = await runOpenSchool('安师大')
  const viaFull = await runOpenSchool('安徽师范大学')
  assert.equal(tabCounts(viaAlias.tabsHtml), tabCounts(viaFull.tabsHtml),
    '简称=' + tabCounts(viaAlias.tabsHtml) + ' 全称=' + tabCounts(viaFull.tabsHtml))
})

await checkAsync('真实 openSchool：简称「安师大」的条数高于纯 Worker 实时结果（预置兜底已并入）', async () => {
  const viaAlias = await runOpenSchool('安师大')
  const counts = Object.fromEntries(Array.from(viaAlias.tabsHtml.matchAll(/data-dim="([a-z]+)">[^（]*（(\d+)）/g)).map((m) => [m[1], Number(m[2])]))
  for (const [key, liveN] of Object.entries(LIVE_COUNTS)) {
    assert.ok(counts[key] > liveN, key + ' 维合并后应多于实时 ' + liveN + '，实际 ' + counts[key])
  }
})

await checkAsync('真实 openSchool：简称路径显示「已按全称查询」徽章，全称路径不显示', async () => {
  const viaAlias = await runOpenSchool('安师大')
  assert.ok(/已按全称查询：安徽师范大学/.test(viaAlias.metaHtml), '简称应显示归一提示，实际：' + viaAlias.metaHtml.slice(0, 200))
  const viaFull = await runOpenSchool('安徽师范大学')
  assert.ok(!/已按全称查询/.test(viaFull.metaHtml), '全称不应显示归一提示')
})

await checkAsync('真实 openSchool：Worker 不可用时，简称不停留在「正在加载」', async () => {
  const viaAlias = await runOpenSchool('安师大', false)
  assert.ok(!/正在加载/.test(viaAlias.tipsHtml), '不应停留在「正在加载」，实际：' + viaAlias.tipsHtml.slice(0, 200))
})

await checkAsync('真实 openSchool：发起新查询时维度按钮立即显示「—」占位，不残留上一校数字', async () => {
  const elements = new Map()
  const mkEl = () => ({
    innerHTML: '', textContent: '', dataset: {}, value: '',
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
  })
  const doc = {
    querySelector(sel) { if (!elements.has(sel)) elements.set(sel, mkEl()); return elements.get(sel) },
    querySelectorAll() { return [] },
  }
  const saved = { window: globalThis.window, document: globalThis.document, location: globalThis.location, fetch: globalThis.fetch }
  globalThis.window = { APP_CONFIG: { API_BASE: 'https://worker.example/api', MOCK: false, DEBUG: false }, scrollTo() {} }
  globalThis.document = doc
  globalThis.location = { href: 'https://pages.example/index.html', origin: 'https://pages.example', search: '' }
  globalThis.fetch = () => new Promise(() => {})
  try {
    const appSrc = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8')
    const cut = appSrc.indexOf('/* ------------------------------------------------ 导师参考')
    const api = new Function(appSrc.slice(0, cut) + '\nreturn { openSchool }')()
    api.openSchool('安徽大学')
    const tabsHtml = elements.get('#tabs') ? elements.get('#tabs').innerHTML : ''
    assert.ok(/宿舍（—）/.test(tabsHtml) && /城市生活（—）/.test(tabsHtml), '占位缺失，实际：' + tabsHtml.slice(0, 300))
    assert.ok(!/宿舍（\d+）/.test(tabsHtml), '不应残留上一校数字，实际：' + tabsHtml.slice(0, 300))
  } finally {
    Object.assign(globalThis, saved)
  }
})

console.log('\n预置兜底合并单测：PASS ' + pass + ' / FAIL ' + fail)
if (fail) process.exitCode = 1
