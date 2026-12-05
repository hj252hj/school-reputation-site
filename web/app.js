/* 择校口碑站前端：零构建、原生 JS。默认读本地真实预置数据，Worker 可用时优先实时/缓存。 */
'use strict'

const CFG = window.APP_CONFIG || { API_BASE: '', MOCK: false, DEBUG: false }
const DIMENSIONS = [
  { key: 'dorm', label: '宿舍', keywords: ['宿舍', '寝室', '住宿', '上床下桌', '独卫', '空调', '热水', '六人间', '四人间', '床铺', '宿管'] },
  { key: 'canteen', label: '食堂', keywords: ['食堂', '饭菜', '伙食', '餐厅', '口味', '早餐', '外卖', '打饭', '窗口', '麻辣香锅'] },
  { key: 'career', label: '就业', keywords: ['就业', '找工作', '招聘', '校招', '实习', '保研', '考研', 'offer', '薪资', '签约', '秋招', '春招'] },
  { key: 'study', label: '学习氛围', keywords: ['学习', '自习', '图书馆', '学风', '课程', '老师', '教授', '考试', '挂科', '绩点', '上课', '科研'] },
  { key: 'city', label: '城市生活', keywords: ['城市', '交通', '地铁', '公交', '周边', '逛街', '商场', '生活成本', '气候', '外卖', '娱乐', '位置'] },
]

// 条数口径说明：同一帖可多维度命中，各维条数之和可能大于去重总帖数
const COUNT_NOTE_SCHOOL = '口径说明：同一帖可同时计入多个维度，各维条数之和可能大于去重后的总帖数；各维内已按原文链接去重。'
const COUNT_NOTE_COMPARE = '对比页按维度分别统计，与预置卡首页显示的「去重后总帖数」口径不同，数字会有差异；两侧均按最后编辑时间分层，只并排陈列不评判优劣。'

const state = {
  presets: null,
  hot: null,
  school: '',
  dimension: 'dorm',
  apiOnline: null,
  hotTopic: '',
}

const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => Array.from(document.querySelectorAll(sel))
const stripTags = (s) => String(s == null ? '' : s).replace(/<\/?[^>]+(>|$)/g, '')
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c])
const safeUrl = (u) => {
  try {
    const parsed = new URL(String(u || '').trim())
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.href : ''
  } catch (_) {
    return ''
  }
}

function apiUrl(path, params) {
  const base = CFG.API_BASE || '/api'
  const u = new URL(base + path, location.href)
  Object.entries(params || {}).forEach(([k, v]) => u.searchParams.set(k, v))
  return u.toString()
}

async function loadJson(path) {
  const res = await fetch(new URL(path, location.href).toString())
  if (!res.ok) throw new Error('读取预置数据失败: ' + res.status)
  return res.json()
}

async function tryApi(path, params) {
  try {
    const res = await fetch(apiUrl(path, params), { headers: { Accept: 'application/json' } })
    if (!res.ok) return null
    const data = await res.json()
    if (data && data.ok !== false) return data
    return null
  } catch (_) {
    return null
  }
}

function sourceBadge(meta) {
  if (!meta) return '<span class="badge">预置数据</span>'
  const map = {
    '24小时缓存': 'cache',
    '实时查询': 'ready',
    '额度用尽返缓存': 'cache',
    '上游异常返缓存': 'cache',
    '降级原文摘录': 'pending',
  }
  return '<span class="badge ' + (map[meta.source] || '') + '">' + esc(meta.source || '预置数据') + '</span>'
}

function renderHome() {
  const schools = (state.presets && state.presets.schools) || []
  $('#school-cards').innerHTML = schools.map((s) => {
    const ready = s.status === 'ready'
    return '<div class="card" data-school="' + esc(s.name) + '">' +
      '<span class="badge ' + (ready ? 'ready' : 'pending') + '">' +
      (ready ? '预置数据 · 真实讨论' : '未同步 · 待实时查询') + '</span>' +
      '<h4>' + esc(s.name) + '</h4>' +
      '<p>' + (ready ? '已收录 ' + s.postCount + ' 条（去重后）真实公开讨论，点击直出' : '暂无预置真实数据，点击后可尝试实时查询') + '</p>' +
      '</div>'
  }).join('')
  $$('#school-cards .card').forEach((card) => {
    card.addEventListener('click', () => openSchool(card.dataset.school))
  })

  const hot = (state.hot && state.hot.items) || []
  // 热榜标题点击 = 站内检索相关讨论（不再直接跳外站），与提示文案完全一致
  $('#hot-list').innerHTML = hot.slice(0, 12).map((it, idx) => {
    const title = stripTags(it.title || '')
    return '<div class="card hot-card" data-term="' + esc(title) + '" data-idx="' + idx + '">' +
      '<button type="button" class="hot-search">' + esc(title) + ' 🔍 站内检索</button>' +
      '<p>' + esc(stripTags(it.summary || '点击标题在站内检索相关讨论')) + '</p>' +
      '</div>'
  }).join('') || '<p class="hint">暂无预置热榜快照。</p>'
  $$('#hot-list .hot-card').forEach((card) => {
    card.addEventListener('click', () => openHotTopic(card.dataset.term))
  })
}

function showView(name) {
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === name))
  $$('.nav-link').forEach((a) => a.classList.toggle('active', a.dataset.view === name))
  window.scrollTo(0, 0)
}

/* ------------------------------------------------ 热榜议题站内检索 */

async function openHotTopic(term) {
  const q = String(term || '').trim()
  if (!q) return
  state.hotTopic = q
  state.school = q
  state.dimension = 'dorm'
  showView('school')
  $('#school-title').textContent = '站内检索：' + q
  $('#school-meta').innerHTML = '<span class="badge">站内检索</span>'
  $('#school-tips').textContent = '正在检索与「' + q + '」相关的公开讨论…'
  $('#tabs').innerHTML = ''
  $('#school-content').innerHTML = '<div class="insufficient">正在检索…</div>'

  const res = await tryApi('/search', { query: q })
  const items = (res && res.items) || []
  $('#school-tips').innerHTML = sourceBadge(res && res.meta) +
    ' <span class="hint">检索词：「' + esc(q) + '」；以下为该议题的公开讨论，点击「查看原文」阅读完整内容。</span>'
  if (!items.length) {
    $('#school-content').innerHTML = '<div class="insufficient">暂未检索到与该议题相关的真实公开讨论；本站不会编造内容。</div>'
    return
  }
  $('#school-content').innerHTML = '<div class="dim-card"><h3>与「' + esc(q) + '」相关的公开讨论（' + items.length + ' 条）</h3>' +
    items.map(postHtml).join('') + '</div>'
}

/* ------------------------------------------------ 学校口碑卡 */

async function openSchool(name) {
  state.school = name
  state.dimension = 'dorm'
  state.hotTopic = ''
  showView('school')
  $('#school-title').textContent = name
  $('#school-meta').innerHTML = ''
  $('#school-tips').textContent = '正在加载…'
  $('#school-content').innerHTML = ''

  const preset = ((state.presets && state.presets.schools) || []).find((s) => s.name === name)
  // 首屏零等待：若存在预置真实数据，先即时渲染，再异步尝试拉取 Worker 实时/缓存结果
  if (preset && preset.status === 'ready') {
    renderSchool(convertPreset(preset), { source: '预置数据' }, preset)
  }

  const live = await tryApi('/school', { q: name })
  if (live && live.dimensions && Object.keys(live.dimensions).length) {
    if (state.school === name && !state.hotTopic) renderSchool(live, live.meta, preset)
  } else if (!preset || preset.status !== 'ready') {
    $('#school-tips').textContent = '该校暂无预置真实数据，实时查询暂不可用。请稍后再试；本站不会编造内容。'
  }
}

function firstCleanSentence(text, maxLen) {
  const clean = stripTags(text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const parts = clean.split(/[。！？!?]/).map((s) => s.trim()).filter(Boolean)
  const chosen = parts.find((s) => s.length >= 10) || parts[0] || clean
  return chosen.length > maxLen ? chosen.slice(0, maxLen) + '…' : chosen
}

/** 学校别名（前端简化版，与 Worker relevance.js 口径一致） */
function schoolAliases(name) {
  const n = String(name || '').trim()
  if (!n) return []
  const out = new Set([n])
  const extra = {
    清华大学: ['清华'], 北京大学: ['北大'], 浙江大学: ['浙大'], 复旦大学: ['复旦'],
    南京大学: ['南大'], 上海交通大学: ['上交', '上海交大'], 武汉大学: ['武大'],
    华中科技大学: ['华科', '华中科大'], 同济大学: ['同济'],
    安徽师范大学: ['安师大'], 芜湖职业技术学院: ['芜职'],
  }
  for (const a of extra[n] || []) out.add(a)
  const m = n.match(/^(.{2,6}?)(大学|学院)$/)
  if (m) out.add(m[1])
  // 显式简称（如「北大」「浙大」）即使只有 2 字也保留；规则派生的简称要求 >=3 字
  return Array.from(out).filter((a) => a === n || a.length >= 3 || (extra[n] || []).includes(a))
}

/** 只保留含目标学校的正文句子（多校盘点帖防串扰） */
function clipToSchool(body, aliases) {
  const text = String(body || '').replace(/\s+/g, ' ').trim()
  if (!text || !aliases.length) return text
  const sentences = text.split(/(?<=[。！？!?；;])/).map((s) => s.trim()).filter(Boolean)
  const kept = sentences.filter((s) => aliases.some((a) => s.includes(a)))
  return kept.join('')
}

function convertPreset(school) {
  const allPosts = []
  const seen = new Set()
  const aliases = schoolAliases(school.name)
  const sourceList = Array.isArray(school.posts) ? school.posts : []
  sourceList.forEach((p) => {
    const key = p.id || p.url
    if (key && seen.has(key)) return
    if (key) seen.add(key)
    // 跨校串扰：无关帖整条剔除；多校盘点帖只保留与所查学校相关的段落
    const hay = stripTags(p.title) + ' ' + stripTags(p.excerpt)
    if (aliases.length && !aliases.some((a) => hay.includes(a))) return
    if (aliases.length && !aliases.some((a) => stripTags(p.title).includes(a))) {
      const clipped = clipToSchool(stripTags(p.excerpt), aliases)
      if (!clipped) return
      allPosts.push({ ...p, excerpt: clipped })
      return
    }
    allPosts.push(p)
  })

  const dims = {}
  const now = Date.now() / 1000
  DIMENSIONS.forEach((d) => {
    const matched = allPosts.filter((p) => {
      if (p.dimension === d.key) return true
      const hay = (stripTags(p.title) + ' ' + stripTags(p.excerpt)).toLowerCase()
      return d.keywords.some((kw) => hay.includes(kw.toLowerCase()))
    })
    matched.sort((a, b) =>
      (Number(b.voteUpCount || b.voteUp || 0) - Number(a.voteUpCount || a.voteUp || 0)) ||
      (Number(b.commentCount || 0) - Number(a.commentCount || 0)) ||
      (Number(b.editTime || 0) - Number(a.editTime || 0))
    )
    const layers = { recent3m: [], within1y: [], older: [] }
    matched.forEach((p) => {
      const t = Number(p.editTime || 0)
      if (!t) layers.older.push(p)
      else if (now - t <= 90 * 86400) layers.recent3m.push(p)
      else if (now - t <= 365 * 86400) layers.within1y.push(p)
      else layers.older.push(p)
    })
    const sufficient = matched.length >= 3

    // 优先使用离线生成并通过四道回链校验的逐维 AI 归纳结论（静态内置）
    const builtIn = school.aiSummaries && school.aiSummaries[d.key]
    const builtInClaims = builtIn && Array.isArray(builtIn.claims) ? builtIn.claims : []
    const useBuiltIn = sufficient && builtInClaims.length > 0
    const claims = useBuiltIn
      ? builtInClaims.map((c) => ({
          text: c.text,
          citations: (c.citations || []).map((x) => ({
            id: x.id, title: x.title, url: x.url, author: x.author || '知乎用户',
            editTime: x.editTime || 0, voteUp: x.voteUp || 0, commentCount: x.commentCount || 0,
          })),
        })).filter((c) => c.text && c.citations.length && c.citations.every((x) => x.url))
      : sufficient
        ? matched.slice(0, 3).map((p) => ({
            text: firstCleanSentence(p.excerpt || p.title, 90),
            citations: [{
              id: p.id,
              title: stripTags(p.title),
              url: p.url,
              author: p.author || '知乎用户',
              editTime: p.editTime || 0,
              voteUp: Number(p.voteUpCount || p.voteUp || 0),
              commentCount: Number(p.commentCount || 0),
            }],
          })).filter((c) => c.text && c.citations[0].url)
        : []

    const makeLayer = (arr) => ({ count: arr.length, posts: arr })
    dims[d.key] = {
      key: d.key,
      label: d.label,
      count: matched.length,
      sufficient,
      insufficient: !sufficient,
      mode: useBuiltIn ? 'llm' : (sufficient ? 'fallback_rule' : 'insufficient'),
      notice: useBuiltIn
        ? ''
        : (sufficient ? '以下为原文摘录，未经 AI 归纳' : '样本少于 3 条，数据不足，不做归纳'),
      claims,
      layers: {
        recent3m: makeLayer(layers.recent3m),
        within1y: makeLayer(layers.within1y),
        year: makeLayer(layers.within1y),
        older: makeLayer(layers.older),
      },
      comments: matched.filter((p) => p.comments && p.comments.length).slice(0, 6).map((p) => ({
        postId: p.id, items: p.comments, label: '平台精选，非按赞排序',
      })),
    }
  })
  return { school: school.name, dimensions: dims, dataMode: 'excerpt' }
}

function postHtml(p) {
  const author = p.author || '知乎用户'
  const vote = Number(p.voteUp !== undefined ? p.voteUp : (p.voteUpCount || 0))
  const cmt = Number(p.commentCount || 0)
  const dateStr = p.date || (p.editTime ? new Date(Number(p.editTime) * 1000).toISOString().slice(0, 10) : '')
  const excerpt = stripTags(p.excerpt || p.plainExcerpt || '')
  const href = safeUrl(p.url)
  return '<div class="post">' +
    '<div class="post-title">' + esc(stripTags(p.title || '（无标题）')) + '</div>' +
    '<div class="post-meta">' + esc(author) + ' · ' + vote + ' 赞同 · ' + cmt + ' 评论' + (dateStr ? ' · 编辑于 ' + esc(dateStr) : '') + '</div>' +
    '<div class="post-excerpt">' + esc(excerpt.slice(0, 180)) + '</div>' +
    (href ? '<a class="btn-link" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">查看原文 ↗</a>' : '') +
    '</div>'
}

function claimsHtml(dim) {
  const claims = Array.isArray(dim.claims) ? dim.claims : []
  if (dim.insufficient) {
    return '<div class="insufficient">数据不足（少于 3 条），不做归纳，仅供缩小范围参考。</div>'
  }
  const modeLabel = dim.mode === 'llm'
    ? 'AI 归纳（逐条已通过回链校验）'
    : (dim.notice || '以下为原文摘录，未经 AI 归纳')
  if (!claims.length) {
    return '<div class="summary-box">' + esc(modeLabel) + '</div>'
  }
  return '<div class="summary-box">' +
    '<div class="summary-head">' + esc(modeLabel) + ' · 当前「' + esc(dim.label || '') + '」维度</div>' +
    claims.map((c) => {
      const rawCits = Array.isArray(c.citations) ? c.citations : []
      // 按 url 去重，避免同一来源被重复渲染
      const seen = new Set()
      const cits = rawCits.filter((cit) => {
        const k = cit.url || cit.id || ''
        if (!k || seen.has(k)) return false
        seen.add(k)
        return true
      })
      const citHtml = cits.map((cit) => {
        const href = safeUrl(cit.url)
        return '<span class="cit-item">' +
          '<span class="cit-author">来源：' + esc(cit.author || '知乎用户') + '</span>' +
          (href
            ? ' <a class="btn-link btn-link-sm" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">查看原文 ↗</a>'
            : '') +
        '</span>'
      }).join(' ')
      return '<div class="claim-row">' +
        '<div class="claim-text">· ' + esc(stripTags(c.text || '')) + '</div>' +
        (citHtml ? '<div class="claim-cits">' + citHtml + '</div>' : '') +
      '</div>'
    }).join('') +
    '<div class="hint">内容来自公开讨论摘要，完整表述请点击查看原文。</div>' +
    '</div>'
}

function renderSchool(data, meta, preset) {
  const currentDim = DIMENSIONS.find((d) => d.key === state.dimension) || DIMENSIONS[0]
  $('#school-tips').innerHTML = sourceBadge(meta) +
    ' <span class="hint">统计口径：按最后编辑时间分层；VoteUpCount 主排序、CommentCount 次排序，0 赞冷门帖全量保留；当前展示「' +
    esc(currentDim.label) + '」维度。</span>'
  $('#school-meta').innerHTML = sourceBadge(meta) +
    (meta && meta.degraded === 'quota' ? '<span class="badge cache">今日额度已用尽，展示缓存</span>' : '') +
    '<span class="badge ' + (preset && preset.status === 'ready' ? 'ready' : 'pending') + '">' +
    (preset && preset.status === 'ready' ? '含预置兜底' : '实时扩展') + '</span>' +
    (data && data.relevance && data.relevance.note
      ? '<span class="badge cache">已过滤跨校串扰</span>' : '')

  $('#tabs').innerHTML = DIMENSIONS.map((d) => {
    const dimObj = data.dimensions && data.dimensions[d.key]
    const cnt = dimObj ? dimObj.count : 0
    return '<button class="tab ' + (d.key === state.dimension ? 'active' : '') + '" data-dim="' + d.key + '">' +
      d.label + '（' + cnt + '）</button>'
  }).join('') + '<div class="count-note">' + esc(COUNT_NOTE_SCHOOL) + '</div>'
  $$('#tabs .tab').forEach((btn) => btn.addEventListener('click', () => {
    state.dimension = btn.dataset.dim
    renderSchool(data, meta, preset)
  }))

  const dim = data.dimensions && data.dimensions[state.dimension]
  if (!dim || !dim.count) {
    $('#school-content').innerHTML = '<div class="insufficient">数据不足（0 条），该维度暂无可展示的真实公开讨论。</div>'
    return
  }
  const layerBox = (keys, label) => {
    let layer = null
    for (const k of keys) {
      if (dim.layers && dim.layers[k]) { layer = dim.layers[k]; break }
    }
    if (!layer || !layer.count) return ''
    return '<div class="layer"><h4>' + label + '（按最后编辑时间 · ' + layer.count + ' 条）</h4>' +
      layer.posts.map(postHtml).join('') + '</div>'
  }
  const comments = (dim.comments || []).length
    ? '<div class="comment-block"><div class="comment-label">平台精选，非按赞排序</div>' +
      dim.comments.map((c) => c.items.map((i) => '<div>· ' + esc(stripTags(i.content || i)) + '</div>').join('')).join('') +
      '</div>'
    : ''
  const relevance = data && data.relevance && data.relevance.note
    ? '<div class="relevance-note">' + esc(data.relevance.note) + '</div>' : ''

  $('#school-content').innerHTML =
    '<div class="dim-card"><h3>' + esc(dim.label) + '</h3>' +
    relevance +
    claimsHtml(dim) +
    layerBox(['recent3m'], '近3月') +
    layerBox(['within1y', 'year'], '近一年') +
    layerBox(['older'], '更早') +
    comments + '</div>'
}

/* ------------------------------------------------ 导师参考 */

function syncMentorInputs(school, mentor) {
  if ($('#mentor-school-input')) $('#mentor-school-input').value = school
  if ($('#mentor-input')) $('#mentor-input').value = mentor
  if ($('#mentor-school-input2')) $('#mentor-school-input2').value = school
  if ($('#mentor-input2')) $('#mentor-input2').value = mentor
}

async function openMentor(school, mentor) {
  syncMentorInputs(school, mentor)
  showView('mentor')
  $('#mentor-crumb').textContent = '导师参考 · ' + mentor
  // 结果页顶部明确显示所查学校与姓名；免责声明固定只出现一次（在 #mentor-note）
  $('#mentor-head').innerHTML = '所查学校：<strong>' + esc(school) + '</strong> ｜ 导师：<strong>' + esc(mentor) + '</strong>' +
    ' <span class="hint">仅展示与该校该导师相关、且通过相关性过滤的公开正面讨论</span>'
  $('#mentor-result').innerHTML = '正在查询…'
  const live = await tryApi('/mentor', { q: school, m: mentor })
  if (!live || !live.items) {
    $('#mentor-result').innerHTML = '<div class="insufficient">暂无可展示的真实公开正面讨论；未收录不代表负面。本站不会编造内容。</div>'
    return
  }
  // 不再输出第二份声明：#mentor-note 已常驻展示，全页仅一次
  $('#mentor-result').innerHTML = sourceBadge(live.meta) +
    (live.items.length
      ? live.items.map((p) => '<div class="dim-card">' + postHtml(p) + '</div>').join('')
      : '<div class="insufficient">暂无符合条件的真实公开正面讨论（已剔除无关帖、其他学校导师帖与招生通知）；未收录不代表负面。</div>')
}

/* ------------------------------------------------ 两校对比 */

function buildOfflineCompare(a, b) {
  const schools = (state.presets && state.presets.schools) || []
  const pa = schools.find((s) => s.name === a && s.status === 'ready')
  const pb = schools.find((s) => s.name === b && s.status === 'ready')
  if (!pa || !pb) return null
  const ca = convertPreset(pa)
  const cb = convertPreset(pb)
  const dimensions = {}
  DIMENSIONS.forEach((d) => {
    const da = ca.dimensions[d.key]
    const db = cb.dimensions[d.key]
    const comparable = !!(da && db && !da.insufficient && !db.insufficient)
    dimensions[d.key] = {
      key: d.key,
      label: d.label,
      comparable,
      insufficient: !comparable,
      note: comparable ? '' : '样本不足，不做对比',
      a: da,
      b: db,
      verdict: null,
    }
  })
  return { a, b, dimensions, verdict: null, meta: { source: '预置数据' } }
}

async function openCompare(a, b) {
  showView('compare')
  $('#compare-result').innerHTML = '正在查询…'
  let data = await tryApi('/compare', { a, b })
  if (!data || !data.dimensions) {
    data = buildOfflineCompare(a, b)
  }
  if (!data || !data.dimensions) {
    $('#compare-result').innerHTML = '<div class="insufficient">对比所需真实数据暂不可用；请稍后再试。本站不会编造内容。</div>'
    return
  }
  const renderSide = (sideKey) => DIMENSIONS.map((d) => {
    const x = data.dimensions[d.key]
    if (!x) return ''
    const side = x[sideKey]
    const n = side ? side.count : 0
    if (x.insufficient) {
      return '<div class="compare-dim"><strong>' + d.label + '</strong>：' + esc(x.note || '样本不足，不做对比') + '（当前 ' + n + ' 条）</div>'
    }
    const claims = (side && Array.isArray(side.claims)) ? side.claims.slice(0, 2) : []
    // 同一 claim 的引用按 url 去重，避免重复渲染
    const claimList = claims.map((c) => {
      const seen = new Set()
      const cits = (c.citations || []).filter((cit) => {
        const k = cit.url || cit.id || ''
        if (!k || seen.has(k)) return false
        seen.add(k)
        return true
      })
      const href = cits.length ? safeUrl(cits[0].url) : ''
      return '<div class="compare-claim">· ' + esc(stripTags(c.text || '')) +
        (href
          ? ' <a class="btn-link btn-link-sm" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">查看原文 ↗</a>'
          : '') +
      '</div>'
    }).join('')
    return '<div class="compare-dim"><strong>' + d.label + '</strong>（' + n + ' 条，按最后编辑时间分层）' +
      (claimList || '<div class="hint">点击单校口碑卡查看完整讨论。</div>') + '</div>'
  }).join('')

  $('#compare-result').innerHTML = sourceBadge(data.meta) +
    '<div class="notice">本页只并排展示两校各维度真实讨论，不评判优劣、不排名；任一侧样本不足的维度明确标注。</div>' +
    '<div class="count-note">' + esc(COUNT_NOTE_COMPARE) + '</div>' +
    '<div class="compare-grid"><div class="compare-col"><h3>' + esc(a) + '</h3>' + renderSide('a') + '</div>' +
    '<div class="compare-col"><h3>' + esc(b) + '</h3>' + renderSide('b') + '</div></div>'
}

/* ------------------------------------------------ 事件与初始化 */

function bindEvents() {
  $$('.nav-link, .crumb a').forEach((el) => el.addEventListener('click', (e) => {
    e.preventDefault()
    showView(el.dataset.view || 'home')
  }))
  $('#school-search').addEventListener('click', () => {
    const q = $('#school-input').value.trim()
    if (q) openSchool(q)
  })
  const mentorFromHome = () => {
    const s = $('#mentor-school-input').value.trim()
    const m = $('#mentor-input').value.trim()
    if (s && m) openMentor(s, m)
  }
  $('#mentor-search').addEventListener('click', mentorFromHome)
  // 导师参考页顶栏搜索入口
  const mentorFromPage = () => {
    const s = $('#mentor-school-input2').value.trim()
    const m = $('#mentor-input2').value.trim()
    if (s && m) openMentor(s, m)
  }
  $('#mentor-search2').addEventListener('click', mentorFromPage)
  ;['#mentor-school-input2', '#mentor-input2', '#mentor-school-input', '#mentor-input'].forEach((sel) => {
    const el = $(sel)
    if (el) el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return
      if (sel.endsWith('2')) mentorFromPage()
      else mentorFromHome()
    })
  })
  $('#compare-run').addEventListener('click', () => {
    const a = $('#compare-a').value.trim()
    const b = $('#compare-b').value.trim()
    if (a && b) openCompare(a, b)
  })
}

async function init() {
  bindEvents()
  try {
    const [presets, hot] = await Promise.all([
      loadJson('data/presets.json'),
      loadJson('data/hot.json').catch(() => ({ items: [] })),
    ])
    state.presets = presets
    state.hot = hot
    renderHome()
    const status = await tryApi('/status', {})
    state.apiOnline = !!status
    const liveHot = await tryApi('/hot', {})
    if (liveHot && liveHot.items && liveHot.items.length) {
      state.hot = liveHot
      renderHome()
    }
  } catch (err) {
    $('#school-cards').innerHTML = '<div class="insufficient">预置数据读取失败：' + esc(err.message) + '</div>'
  }
}

init()
