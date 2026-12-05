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

const state = {
  presets: null,
  hot: null,
  school: '',
  dimension: 'dorm',
  apiOnline: null,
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
      '<p>' + (ready ? '已收录 ' + s.postCount + ' 条真实公开讨论，点击直出' : '暂无预置真实数据，点击后可尝试实时查询') + '</p>' +
      '</div>'
  }).join('')
  $$('#school-cards .card').forEach((card) => {
    card.addEventListener('click', () => openSchool(card.dataset.school))
  })

  const hot = (state.hot && state.hot.items) || []
  $('#hot-list').innerHTML = hot.slice(0, 12).map((it) => {
    const href = safeUrl(it.url)
    return '<div class="card hot-card">' +
      (href
        ? '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(it.title) + ' ↗</a>'
        : '<span>' + esc(it.title) + '</span>') +
      '<p>' + esc(stripTags(it.summary || '点击查看知乎原文')) + '</p>' +
      '</div>'
  }).join('') || '<p class="hint">暂无预置热榜快照。</p>'
}

function showView(name) {
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === name))
  $$('.nav-link').forEach((a) => a.classList.toggle('active', a.dataset.view === name))
  window.scrollTo(0, 0)
}

async function openSchool(name) {
  state.school = name
  state.dimension = 'dorm'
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
    if (state.school === name) renderSchool(live, live.meta, preset)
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

function convertPreset(school) {
  const allPosts = []
  const seen = new Set()
  const sourceList = Array.isArray(school.posts) ? school.posts : []
  sourceList.forEach((p) => {
    const key = p.id || p.url
    if (key && seen.has(key)) return
    if (key) seen.add(key)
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
    const claims = sufficient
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
      mode: sufficient ? 'fallback_rule' : 'insufficient',
      notice: sufficient ? '以下为原文摘录，未经 AI 归纳' : '样本少于 3 条，数据不足，不做归纳',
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
    '<div class="summary-head">' + esc(modeLabel) + '</div>' +
    claims.map((c) => {
      const cits = Array.isArray(c.citations) ? c.citations : []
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
    (preset && preset.status === 'ready' ? '含预置兜底' : '实时扩展') + '</span>'

  $('#tabs').innerHTML = DIMENSIONS.map((d) => {
    const dimObj = data.dimensions && data.dimensions[d.key]
    const cnt = dimObj ? dimObj.count : 0
    return '<button class="tab ' + (d.key === state.dimension ? 'active' : '') + '" data-dim="' + d.key + '">' +
      d.label + '（' + cnt + '）</button>'
  }).join('')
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

  $('#school-content').innerHTML =
    '<div class="dim-card"><h3>' + esc(dim.label) + '</h3>' +
    claimsHtml(dim) +
    layerBox(['recent3m'], '近3月') +
    layerBox(['within1y', 'year'], '近一年') +
    layerBox(['older'], '更早') +
    comments + '</div>'
}

async function openMentor(school, mentor) {
  showView('mentor')
  $('#mentor-result').innerHTML = '正在查询…'
  const live = await tryApi('/mentor', { q: school, m: mentor })
  if (!live || !live.items) {
    $('#mentor-result').innerHTML = '<div class="insufficient">暂无可展示的真实公开正面讨论；未收录不代表负面。本站不会编造内容。</div>'
    return
  }
  $('#mentor-result').innerHTML = sourceBadge(live.meta) +
    '<div class="notice">' + esc(live.notice || '口碑推荐，非全面评价；仅收录公开正面讨论，未收录不代表负面') + '</div>' +
    (live.items.length
      ? live.items.map((p) => '<div class="dim-card">' + postHtml(p) + '</div>').join('')
      : '<div class="insufficient">暂无符合条件的真实公开正面讨论；未收录不代表负面。</div>')
}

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
    const claimList = claims.map((c) => {
      const cit = c.citations && c.citations[0]
      const href = cit ? safeUrl(cit.url) : ''
      return '<div class="compare-claim">· ' + esc(stripTags(c.text || '')) +
        (href
          ? ' <a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">查看原文 ↗</a>'
          : '') +
      '</div>'
    }).join('')
    return '<div class="compare-dim"><strong>' + d.label + '</strong>（' + n + ' 条，按最后编辑时间分层）' +
      (claimList || '<div class="hint">点击单校口碑卡查看完整讨论。</div>') + '</div>'
  }).join('')

  $('#compare-result').innerHTML = sourceBadge(data.meta) +
    '<div class="notice">本页只并排展示两校各维度真实讨论，不评判优劣、不排名；任一侧样本不足的维度明确标注。</div>' +
    '<div class="compare-grid"><div class="compare-col"><h3>' + esc(a) + '</h3>' + renderSide('a') + '</div>' +
    '<div class="compare-col"><h3>' + esc(b) + '</h3>' + renderSide('b') + '</div></div>'
}

function bindEvents() {
  $$('.nav-link, .crumb a').forEach((el) => el.addEventListener('click', (e) => {
    e.preventDefault()
    showView(el.dataset.view || 'home')
  }))
  $('#school-search').addEventListener('click', () => {
    const q = $('#school-input').value.trim()
    if (q) openSchool(q)
  })
  $('#mentor-search').addEventListener('click', () => {
    const s = $('#mentor-school-input').value.trim()
    const m = $('#mentor-input').value.trim()
    if (s && m) openMentor(s, m)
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
    if (status && status.upstreamConfigured === false) {
      // 上游未配置：首屏保持预置数据直出，不打扰用户
    }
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
