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
  queryNormalization: null,
}

// 异步请求序号：每发起一次视图切换就递增，回来时序号不符即丢弃结果，
// 防止快速连续操作时慢响应覆盖当前视图。
let viewSeq = 0
const nextSeq = () => ++viewSeq
const isStale = (seq) => seq !== viewSeq

const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => Array.from(document.querySelectorAll(sel))
const stripTags = (s) => String(s == null ? '' : s).replace(/<\/?[^>]+(>|$)/g, '')
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c])
// 外链只放行 https：防 http 明文劫持与 javascript: 等伪协议注入
const safeUrl = (u) => {
  try {
    const parsed = new URL(String(u || '').trim())
    return parsed.protocol === 'https:' ? parsed.href : ''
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
      '<p>' + (ready ? '已收录 ' + s.postCount + ' 条（去重、剔除无关帖后）真实公开讨论，点击直出' : '暂无预置真实数据，点击后可尝试实时查询') + '</p>' +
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
  const seq = nextSeq()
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
  if (isStale(seq)) return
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
  const seq = nextSeq()
  state.school = name
  state.dimension = 'dorm'
  state.hotTopic = ''
  state.queryNormalization = null
  showView('school')
  $('#school-title').textContent = name
  $('#school-meta').innerHTML = ''
  $('#school-tips').textContent = '正在加载…'
  $('#school-content').innerHTML = ''
  // 新搜索开始即把维度按钮重置为加载占位，避免异步返回前残留上一所学校的数字
  $('#tabs').innerHTML = DIMENSIONS.map((d) =>
    '<button class="tab ' + (d.key === state.dimension ? 'active' : '') + '" data-dim="' + d.key + '">' +
    d.label + '（—）</button>'
  ).join('') + '<div class="count-note">' + esc(COUNT_NOTE_SCHOOL) + '</div>'

  const findPreset = (n) => ((state.presets && state.presets.schools) || []).find((s) => s.name === n)
  const preset = findPreset(name)
  const presetCard = preset && preset.status === 'ready' ? convertPreset(preset) : null
  // 首屏零等待：若存在预置真实数据，先即时渲染，再异步尝试拉取 Worker 实时/缓存结果
  if (presetCard) {
    renderSchool(presetCard, { source: '预置数据' }, preset)
  }

  const live = await tryApi('/school', { q: name })
  if (isStale(seq) || state.school !== name || state.hotTopic) return
  if (live && live.dimensions && Object.keys(live.dimensions).length) {
    // Worker 把简称归一成全称后，预置匹配也必须按全称来；否则「安师大」这类简称
    // 匹配不到名为「安徽师范大学」的预置，只剩 Worker 实时结果，丢掉预置兜底与 AI 归纳。
    const norm = live.queryNormalization || {}
    const normPreset = norm.fullName && norm.fullName !== name ? findPreset(norm.fullName) : null
    const baseCard = normPreset && normPreset.status === 'ready' ? convertPreset(normPreset) : presetCard
    const basePreset = normPreset && normPreset.status === 'ready' ? normPreset : preset
    // 任一维度取「预置 + 实时去重」后的全集，条数不得少于预置；AI 归纳 claims 也取并集
    const merged = mergeSchoolCards(baseCard, live)
    state.queryNormalization = norm
    renderSchool(merged, live.meta, basePreset)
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

/** 规范化链接：忽略 utm 等查询串，同一篇回答只算一条 */
function canonUrl(u) {
  try {
    const x = new URL(String(u || '').trim())
    return (x.origin + x.pathname).replace(/\/+$/, '').toLowerCase()
  } catch (_) {
    return String(u || '').split('?')[0].replace(/\/+$/, '').toLowerCase()
  }
}

/** 按规范化链接去重（保持原顺序） */
function dedupePosts(list) {
  const seen = new Set()
  return (list || []).filter((p) => {
    const k = canonUrl(p && p.url) || (p && p.id) || ''
    if (!k || seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/** 引用去重：规范化链接 + 作者/标题，避免同一来源行渲染两次 */
function dedupeCitations(list) {
  const seen = new Set()
  return (list || []).filter((c) => {
    if (!c) return false
    const k1 = canonUrl(c.url)
    const k2 = (c.author || '') + '|' + (c.title || '')
    if ((k1 && seen.has(k1)) || seen.has(k2)) return false
    if (k1) seen.add(k1)
    seen.add(k2)
    return true
  })
}

/** 结论去重：逐字相同，或归一化后共享 10 字以上连续片段（同一句的改写），只留一条 */
function claimNearKey(text) {
  return stripTags(text || '').toLowerCase().replace(/[^一-龥a-z0-9]/g, '')
}
function claimNearDup(a, b) {
  const ka = claimNearKey(a)
  const kb = claimNearKey(b)
  if (!ka || !kb) return false
  if (ka === kb) return true
  // 长公共子串：滚动 DP，同一句增删几个字仍能识别
  const dp = new Array(kb.length + 1).fill(0)
  let best = 0
  for (let i = 1; i <= ka.length; i += 1) {
    for (let j = kb.length; j >= 1; j -= 1) {
      dp[j] = ka[i - 1] === kb[j - 1] ? dp[j - 1] + 1 : 0
      if (dp[j] > best) best = dp[j]
    }
  }
  return best >= 10
}
function dedupeClaims(list) {
  const out = []
  for (const c of list || []) {
    const text = stripTags(c && c.text)
    if (!text || out.some((prev) => claimNearDup(prev.text, text))) continue
    out.push({ ...c, citations: dedupeCitations(c.citations) })
  }
  return out
}

/** 预置数据的口径说明：只如实描述离线精修时实际做过的处理 */
function presetRelevanceNote(rel) {
  if (!rel) return ''
  const parts = []
  if (rel.dropped) parts.push('剔除与所查学校无关的帖子 ' + rel.dropped + ' 条')
  if (rel.trimmed) parts.push('摘录截取为只含所查学校的句子 ' + rel.trimmed + ' 条')
  if (rel.titleOnly) parts.push('无法锚定到所查学校的摘录 ' + rel.titleOnly + ' 条改为仅显示标题与原文链接')
  return parts.length ? '摘录按所查学校名/别名锚定取段：' + parts.join('；') : ''
}

function convertPreset(school) {
  // 预置帖子已在离线精修时按「所查学校名/别名」锚定摘录；这里只做去重与五维归类。
  // 五维归类只看标题+摘录里的维度关键词（与线上实时口径一致，不再依赖检索词标签）。
  const allPosts = dedupePosts(Array.isArray(school.posts) ? school.posts : [])

  const dims = {}
  const now = Date.now() / 1000
  DIMENSIONS.forEach((d) => {
    const matched = allPosts.filter((p) => {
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

    // 逐维结论一律来自离线精修后静态内置的 aiSummaries（AI 结论或原文摘录，已按同一套闸门处理）
    const built = school.aiSummaries && school.aiSummaries[d.key]
    const builtClaims = built && Array.isArray(built.claims)
      ? dedupeClaims(built.claims).filter((c) => c.text && (c.citations || []).length && c.citations.every((x) => x.url))
      : []
    const mode = (built && built.mode === 'llm')
      ? 'llm'
      : (!sufficient ? 'insufficient' : ((built && built.mode) || 'fallback_rule'))
    const notice = mode === 'llm'
      ? ''
      : (mode === 'insufficient' ? '样本少于 3 条，数据不足，不做归纳' : '以下为原文摘录，未经 AI 归纳')

    const makeLayer = (arr) => ({ count: arr.length, posts: arr })
    dims[d.key] = {
      key: d.key,
      label: d.label,
      count: matched.length,
      sufficient,
      insufficient: !sufficient,
      mode,
      notice,
      // AI 归纳 claims 不因条数不足而清空：预置已离线校验通过，必须保留
      claims: builtClaims,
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
  return {
    school: school.name,
    dimensions: dims,
    dataMode: 'excerpt',
    relevance: { note: presetRelevanceNote(school.relevance) },
  }
}

/**
 * 预置兜底合并：任一维度取「预置 + 实时去重」后的全集。
 * 硬规则：实时结果不得让任何维度的帖子条数少于预置；AI 归纳 claims 同样取并集，不得丢失。
 */
function mergeSchoolCards(presetCard, liveCard) {
  if (!presetCard || !presetCard.dimensions) return liveCard
  if (!liveCard || !liveCard.dimensions) return presetCard
  const out = {
    ...liveCard,
    school: liveCard.school || presetCard.school,
    dimensions: {},
  }
  DIMENSIONS.forEach((d) => {
    const p = presetCard.dimensions[d.key] || {}
    const l = liveCard.dimensions[d.key] || {}
    // 按规范化链接去重，预置在前，实时在后；保证预置帖全部保留
    const posts = dedupePosts([
      ...collectLayerPosts(p),
      ...collectLayerPosts(l),
    ])
    const claims = dedupeClaims([
      ...(Array.isArray(p.claims) ? p.claims : []),
      ...(Array.isArray(l.claims) ? l.claims : []),
    ])
    const layer = (arr) => ({ count: arr.length, posts: arr })
    const presetCount = Number(p.count || collectLayerPosts(p).length)
    const sufficient = posts.length >= 3 || !!p.sufficient
    out.dimensions[d.key] = {
      ...l,
      ...p,
      ...(l.mode === 'llm' || p.mode === 'llm' ? { mode: 'llm' } : {}),
      key: d.key,
      label: d.label || l.label || p.label,
      count: Math.max(posts.length, presetCount),
      sufficient,
      insufficient: !sufficient,
      notice: (l.mode === 'llm' || p.mode === 'llm') ? '' : (l.notice || p.notice || ''),
      claims,
      layers: {
        recent3m: layer(posts.filter((x) => inLayer(x, 'recent3m'))),
        within1y: layer(posts.filter((x) => inLayer(x, 'within1y'))),
        year: layer(posts.filter((x) => inLayer(x, 'within1y'))),
        older: layer(posts.filter((x) => inLayer(x, 'older'))),
      },
      comments: [...(p.comments || []), ...(l.comments || [])].slice(0, 8),
    }
  })
  out.relevance = liveCard.relevance || presetCard.relevance
  return out
}

/** 汇总一个维度的三层帖子（兼容 year/within1y 两种命名） */
function collectLayerPosts(dim) {
  if (!dim || !dim.layers) return []
  const seen = new Set()
  const out = []
  for (const key of ['recent3m', 'within1y', 'year', 'older']) {
    const arr = (dim.layers[key] && dim.layers[key].posts) || []
    arr.forEach((p) => {
      const k = canonUrl(p && p.url) || (p && p.id)
      if (!k || seen.has(k)) return
      seen.add(k)
      out.push(p)
    })
  }
  return out
}

/** 帖子归属时间层（与 convertPreset / Worker 一致） */
function inLayer(p, key) {
  const t = Number(p && p.editTime || 0)
  if (!t) return key === 'older'
  const age = Date.now() / 1000 - t
  if (key === 'recent3m') return age <= 90 * 86400
  if (key === 'within1y') return age > 90 * 86400 && age <= 365 * 86400
  return age > 365 * 86400
}

function postHtml(p) {
  const author = p.author || '知乎用户'
  const vote = Number(p.voteUp !== undefined ? p.voteUp : (p.voteUpCount || 0))
  const cmt = Number(p.commentCount || 0)
  const dateStr = p.date || (p.editTime ? new Date(Number(p.editTime) * 1000).toISOString().slice(0, 10) : '')
  const excerpt = stripTags(p.excerpt || p.plainExcerpt || '')
  const href = safeUrl(p.url)
  const excerptHtml = excerpt
    ? '<div class="post-excerpt">' + esc(excerpt.slice(0, 180)) + '</div>'
    : (p.relevanceNote
      ? '<div class="post-excerpt hint">该帖摘录无法锚定到所查学校名，仅保留标题与原文链接。</div>'
      : '')
  return '<div class="post">' +
    '<div class="post-title">' + esc(stripTags(p.title || '（无标题）')) + '</div>' +
    '<div class="post-meta">' + esc(author) + ' · ' + vote + ' 赞同 · ' + cmt + ' 评论' + (dateStr ? ' · 编辑于 ' + esc(dateStr) : '') + '</div>' +
    excerptHtml +
    (href ? '<a class="btn-link" href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">查看原文 ↗</a>' : '') +
    '</div>'
}

function claimsHtml(dim) {
  const claims = dedupeClaims(Array.isArray(dim.claims) ? dim.claims : [])
  if (dim.insufficient && !claims.length) {
    return '<div class="insufficient">公开讨论不足，暂无可靠归纳；请查看下方真实原文摘录。</div>'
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
      // 引用按规范化链接 + 作者/标题去重，避免同一来源行渲染两次
      const cits = dedupeCitations(Array.isArray(c.citations) ? c.citations : [])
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
  const relNote = data && data.relevance && data.relevance.note
  const relTier = data && data.relevance && data.relevance.tier
  $('#school-meta').innerHTML = sourceBadge(meta) +
    (state.queryNormalization && state.queryNormalization.normalized
      ? '<span class="badge ready">已按全称查询：' + esc(state.queryNormalization.fullName) + '</span>' : '') +
    (meta && meta.degraded === 'quota' ? '<span class="badge cache">今日额度已用尽，展示缓存</span>' : '') +
    '<span class="badge ' + (preset && preset.status === 'ready' ? 'ready' : 'pending') + '">' +
    (preset && preset.status === 'ready' ? '含预置兜底' : '实时扩展') + '</span>' +
    (relTier === 'relaxed'
      ? '<span class="badge cache">该维度公开讨论较少，已放宽收录口径</span>'
      : relTier === 'insufficient'
        ? '<span class="badge pending">公开讨论不足，暂无可靠归纳</span>' : '') +
    (relNote ? '<span class="badge cache" title="' + esc(relNote) + '">摘录已按所查学校名锚定取段</span>' : '')

  $('#tabs').innerHTML = DIMENSIONS.map((d) => {
    const dimObj = data.dimensions && data.dimensions[d.key]
    // 按钮条数与列表条数统一按「去重后实际渲染的帖子」口径
    const cnt = dimObj ? dedupePosts(collectLayerPosts(dimObj)).length : 0
    return '<button class="tab ' + (d.key === state.dimension ? 'active' : '') + '" data-dim="' + d.key + '">' +
      d.label + '（' + cnt + '）</button>'
  }).join('') + '<div class="count-note">' + esc(COUNT_NOTE_SCHOOL) + '</div>'
  $$('#tabs .tab').forEach((btn) => btn.addEventListener('click', () => {
    state.dimension = btn.dataset.dim
    renderSchool(data, meta, preset)
  }))

  const dim = data.dimensions && data.dimensions[state.dimension]
  const actualCount = dim ? dedupePosts(collectLayerPosts(dim)).length : 0
  if (!dim || !actualCount) {
    $('#school-content').innerHTML = '<div class="insufficient">数据不足（0 条），该维度暂无可展示的真实公开讨论。</div>'
    return
  }
  const layerBox = (keys, label) => {
    let layer = null
    for (const k of keys) {
      if (dim.layers && dim.layers[k]) { layer = dim.layers[k]; break }
    }
    if (!layer || !layer.count) return ''
    const layerPosts = dedupePosts(layer.posts)
    return '<div class="layer"><h4>' + label + '（按最后编辑时间 · ' + layerPosts.length + ' 条）</h4>' +
      layerPosts.map(postHtml).join('') + '</div>'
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
  const seq = nextSeq()
  syncMentorInputs(school, mentor)
  showView('mentor')
  $('#mentor-crumb').textContent = '导师参考 · ' + mentor
  // 结果页顶部明确显示所查学校与姓名；免责声明固定只出现一次（在 #mentor-note）
  $('#mentor-head').innerHTML = '所查学校：<strong>' + esc(school) + '</strong> ｜ 导师：<strong>' + esc(mentor) + '</strong>' +
    ' <span class="hint">仅展示与该校该导师相关、且通过相关性过滤的公开正面讨论</span>'
  $('#mentor-result').innerHTML = '正在查询…'
  const live = await tryApi('/mentor', { q: school, m: mentor })
  if (isStale(seq)) return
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
  const seq = nextSeq()
  showView('compare')
  $('#compare-result').innerHTML = '正在查询…'
  let data = await tryApi('/compare', { a, b })
  if (isStale(seq)) return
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
    const claims = (side && Array.isArray(side.claims)) ? dedupeClaims(side.claims).slice(0, 2) : []
    // 同一 claim 的引用按规范化链接去重，避免重复渲染
    const claimList = claims.map((c) => {
      const cits = dedupeCitations(c.citations || [])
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
  // 三个主输入框补绑回车提交
  const submitSchool = () => {
    const q = $('#school-input').value.trim()
    if (q) openSchool(q)
  }
  const submitCompare = () => {
    const a = $('#compare-a').value.trim()
    const b = $('#compare-b').value.trim()
    if (a && b) openCompare(a, b)
  }
  ;[['#school-input', submitSchool], ['#compare-a', submitCompare], ['#compare-b', submitCompare]].forEach(([sel, fn]) => {
    const el = $(sel)
    if (el) el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); fn() }
    })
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
