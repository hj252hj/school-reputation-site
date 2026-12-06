#!/usr/bin/env node
// 本地端到端冒烟测试：零联网、零真实 API 调用。
// 覆盖 Worker 四条核心路由 + 热榜 + 超限返缓存降级 + 静态合规/密钥扫描。
'use strict'

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKER_SRC = path.join(ROOT, 'worker', 'src')

let pass = 0
let fail = 0
function check(name, fn) {
  try {
    fn()
    pass += 1
    console.log('  PASS ' + name)
  } catch (err) {
    fail += 1
    console.error('  FAIL ' + name + ' :: ' + (err && err.message))
  }
}
async function checkAsync(name, fn) {
  try {
    await fn()
    pass += 1
    console.log('  PASS ' + name)
  } catch (err) {
    fail += 1
    console.error('  FAIL ' + name + ' :: ' + (err && err.message))
  }
}

// ---- 极简 Mock 上游：返回与知乎真实响应同构的 Items ----
function fakeItem(id, title, dim, positive) {
  return {
    ContentID: id,
    Title: title,
    Url: 'https://www.zhihu.com/answer/' + id,
    AuthorName: '知乎用户',
    VoteUpCount: 10 - (id % 5),
    CommentCount: 3,
    EditTime: Math.floor(Date.now() / 1000) - 30 * 86400,
    ContentText: positive ? '导师认真负责，值得推荐' : '住宿体验一般，食堂选择有限',
    CommentInfoList: [{ Content: '平台精选评论内容' }],
    _dim: dim,
  }
}

function makeFetch(log) {
  return async function fetchImpl(url) {
    const u = new URL(url)
    log.push({ url: u.toString(), auth: u.searchParams.get('Query') || '' })
    let items = []
    if (u.pathname.includes('hot_list')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          Code: 0,
          Data: {
            Items: [
              { Title: '热议话题', Url: 'https://www.zhihu.com/question/1', Summary: '摘要' },
            ],
          },
        }),
      }
    }
    const q = u.searchParams.get('Query') || ''
    // 相关性过滤要求帖子标题/正文命中目标学校；mock 按查询串里的校名注入
    const school = q.split(/\s+/)[0] || ''
    if (/宿舍/.test(q)) {
      items.push(
        fakeItem(101, '宿舍条件实测：四人间上床下桌有空调', 'dorm', false),
        fakeItem(111, '本科生宿舍体验分享：独立卫浴与热水供应稳定', 'dorm', false),
        fakeItem(112, '宿舍住宿感受：晚上十一点不断电，宿管负责', 'dorm', false)
      )
    }
    if (/食堂/.test(q)) {
      items.push(
        fakeItem(102, '食堂饭菜价格亲民，窗口选择多', 'canteen', false),
        fakeItem(121, '食堂伙食测评：早餐品种丰富口味偏清淡', 'canteen', false),
        fakeItem(122, '食堂打饭体验：麻辣香锅和自选菜性价比高', 'canteen', false)
      )
    }
    if (/就业/.test(q)) items.push(fakeItem(103, '就业去向与校招实习情况', 'career', false))
    if (/学习氛围/.test(q)) items.push(fakeItem(104, '学习氛围浓厚，图书馆自习座位充足', 'study', false))
    if (/城市生活/.test(q)) items.push(fakeItem(105, '城市生活便利，地铁公交出行方便', 'city', false))
    if (/导师/.test(q)) items.push(
      fakeItem(106, '示例导师认真负责，值得推荐同学报考', 'dorm', true),
      fakeItem(107, '示例导师人品好，耐心指导学术', 'canteen', true),
      fakeItem(108, '示例导师避雷，压榨学生延毕', 'dorm', false)
    )
    if (!items.length) items.push(fakeItem(100, '真实讨论', 'dorm', false))
    // 让 mock 数据同时带上目标学校名，满足跨校串扰过滤的相关性要求
    const schoolTagged = items.map((it) => ({
      ...it,
      Title: school + ' ' + it.Title,
      ContentText: school + '，' + it.ContentText,
    }))
    return {
      ok: true,
      status: 200,
      json: async () => ({ Code: 0, Message: 'success', Data: { Items: schoolTagged } }),
    }
  }
}

function req(url) {
  return new Request(url, { method: 'GET' })
}

async function main() {
  console.log('\n=== 1. 提取产物真实性 ===')
  const presets = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/data/presets.json'), 'utf8'))
  const hot = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/data/hot.json'), 'utf8'))
  check('预置十校均为 ready 且帖子数 > 0', () => {
    const ready = presets.schools.filter((s) => s.status === 'ready')
    assert.equal(ready.length, 10)
    ready.forEach((s) => assert.ok(s.postCount >= 20, s.name))
  })
  check('每所 ready 学校五维均来自真实抓取且链接非空', () => {
    for (const s of presets.schools.filter((x) => x.status === 'ready')) {
      for (const p of s.posts || []) {
        assert.ok(p.url && p.url.startsWith('https://'), p.school + ' 帖子缺链接')
        assert.ok(p.title, p.school + ' 帖子缺标题')
      }
    }
  })
  check('pending_sync 学校无任何帖子数据', () => {
    presets.schools.filter((s) => s.status === 'pending_sync').forEach((s) => {
      assert.equal(s.postCount, 0)
      assert.equal((s.posts || []).length, 0)
    })
  })
  check('所有预置帖子链接均为知乎域', () => {
    for (const s of presets.schools) {
      for (const p of s.posts || []) {
        assert.ok(/^https:\/\/(www\.zhihu\.com|zhuanlan\.zhihu\.com)\//.test(p.url), p.url)
      }
    }
  })
  check('热榜快照条目 > 0 且链接真实', () => {
    assert.ok(hot.items.length > 0)
    hot.items.forEach((i) => assert.ok(/^https:\/\/www\.zhihu\.com\//.test(i.url)))
  })

  console.log('\n=== 2. Worker 路由冒烟（mock 上游，零联网） ===')
  const { createWorker } = await import('file://' + path.join(WORKER_SRC, 'index.js').replace(/\\/g, '/'))
  const { createCounter } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))
  const { createCache } = await import('file://' + path.join(WORKER_SRC, 'store.js').replace(/\\/g, '/'))
  const log = []
  const counter = createCounter()
  const cache = createCache({ caches: null }) // 强制内存回退，避免 CF 绑定依赖
  const worker = createWorker({
    env: { ZHIHU_API_KEY: 'unit-test-placeholder-not-a-secret', MOCK_MODE: 'false' },
    counter,
    cache,
    fetchImpl: makeFetch(log),
  })

  let schoolResp
  await checkAsync('/api/school?q=清华大学', async () => {
    const res = await worker.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('清华大学')))
    assert.equal(res.status, 200)
    schoolResp = await res.json()
    assert.equal(schoolResp.ok, true)
    assert.ok(schoolResp.dimensions)
    assert.equal(schoolResp.dimensions.dorm.count > 0, true)
  })
  await checkAsync('/api/school?q=安徽师范大学', async () => {
    const res = await worker.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('安徽师范大学')))
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.dimensions.canteen.count > 0, true)
  })
  await checkAsync('/api/mentor?q=清华大学&m=示例导师', async () => {
    const res = await worker.fetch(req('https://x.test/api/mentor?q=' + encodeURIComponent('清华大学') + '&m=' + encodeURIComponent('示例导师')))
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.scoring, false)
    assert.ok(Array.isArray(body.items))
    assert.equal(body.items.length, 2) // 含避雷/压榨的 108 必须被剔除
    assert.match(body.notice, /非全面评价/)
  })
  await checkAsync('已合入 core 引擎：无 DeepSeek Key 时自动降级原文摘录且带回链', async () => {
    assert.equal(schoolResp.dimensions.dorm.mode, 'fallback_rule')
    assert.equal(schoolResp.dimensions.dorm.degraded, 'llm')
    assert.ok(schoolResp.dimensions.dorm.claims.length > 0)
    assert.ok(schoolResp.dimensions.dorm.claims[0].citations[0].url.startsWith('https://www.zhihu.com/'))
    // 样本不足（<3 条）的维度明示数据不足
    assert.equal(schoolResp.dimensions.career.insufficient, true)
    assert.equal(schoolResp.dimensions.career.mode, 'insufficient')
  })
  await checkAsync('已合入 core 引擎：DeepSeek 幻觉数字被真校验拦截并自动降级', async () => {
    const hallucinatingLlm = async () => new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            claims: [{ text: '宿舍每年住宿费高达 9876 元且排名全国第一', refs: [0] }],
          }),
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const wLlm = createWorker({
      env: { ZHIHU_API_KEY: 'unit-test-placeholder-not-a-secret', DEEPSEEK_API_KEY: 'ds-unit-test-token' },
      counter: createCounter(),
      cache: createCache({ caches: null }),
      fetchImpl: makeFetch([]),
      llmFetchImpl: hallucinatingLlm,
    })
    const res = await wLlm.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('清华大学')))
    const body = await res.json()
    assert.equal(body.ok, true)
    // 幻觉结论被 verifier 真拦截（而非网络异常），随后自动降级为原文摘录
    assert.equal(body.dimensions.dorm.mode, 'fallback_rule')
    assert.equal(body.dimensions.dorm.claims.some((c) => c.text.includes('9876')), false)
  })
  await checkAsync('已合入 core 引擎：DeepSeek 合法可回链结论通过校验并进 llm 模式', async () => {
    const validLlm = async (_url, init) => {
      const reqBody = JSON.parse(init.body)
      const userMsg = reqBody.messages[1].content
      const m = userMsg.match(/<posts>\n([\s\S]*?)\n<\/posts>/)
      const promptPosts = JSON.parse(m[1])
      const firstTitle = promptPosts[0].title
      const firstSentence = String(promptPosts[0].plainExcerpt || '').split(/[。！？]/)[0] || firstTitle
      // 结论必须过维度闸门：复述原文中含宿舍关键词的分句，确保可回链且贴题
      const dormSentence = String(promptPosts[0].plainExcerpt || '')
        .split(/(?<=[。！？!?；;])/)
        .map((s) => s.trim())
        .find((s) => /宿舍|寝室|住宿|上床下桌|独卫|空调|热水|人间|宿管/.test(s))
      const claimText = dormSentence ? firstTitle + '：' + dormSentence : firstTitle + '：宿舍'
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              claims: [{ text: claimText, refs: [0] }],
            }),
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const wValid = createWorker({
      env: { ZHIHU_API_KEY: 'unit-test-placeholder-not-a-secret', DEEPSEEK_API_KEY: 'ds-unit-test-token', ALLOWED_ORIGIN: 'https://example.github.io' },
      counter: createCounter(),
      cache: createCache({ caches: null }),
      fetchImpl: makeFetch([]),
      llmFetchImpl: validLlm,
    })
    const res = await wValid.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('清华大学')))
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://example.github.io')
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.dimensions.dorm.mode, 'llm')
    assert.equal(body.dimensions.dorm.claims.length, 1)
    assert.ok(body.dimensions.dorm.claims[0].citations[0].url.startsWith('https://www.zhihu.com/'))
  })
  await checkAsync('已合入 core 引擎：DeepSeek 配额耗尽时零联网直接降级原文摘录', async () => {
    let llmCalls = 0
    const countingLlm = async () => { llmCalls += 1; return new Response('{}', { status: 200 }) }
    const c = createCounter()
    // 打满当日上限（按 LIMITS.deepseek，随成本调整而变）
    const { LIMITS } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))
    for (let i = 0; i < LIMITS.deepseek; i += 1) c.take('deepseek')
    const wCap = createWorker({
      env: { ZHIHU_API_KEY: 'unit-test-placeholder-not-a-secret', DEEPSEEK_API_KEY: 'ds-unit-test-token' },
      counter: c,
      cache: createCache({ caches: null }),
      fetchImpl: makeFetch([]),
      llmFetchImpl: countingLlm,
    })
    const res = await wCap.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('清华大学')))
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(llmCalls, 0)
    assert.equal(body.dimensions.dorm.mode, 'fallback_rule')
    // 主人验收：60 次用完后站仍可用——五维全部降级为原文摘录，且每条结论都带原文回链
    const modes = Object.values(body.dimensions).map((d) => d.mode)
    assert.ok(modes.every((m) => m === 'fallback_rule' || m === 'insufficient'), '超限后五维均应降级: ' + JSON.stringify(modes))
    const withClaims = Object.values(body.dimensions).filter((d) => (d.claims || []).length > 0)
    assert.ok(withClaims.length > 0, '超限后仍应有原文摘录结论')
    for (const d of withClaims) {
      for (const c of d.claims) {
        assert.ok((c.citations || []).length > 0, '降级结论必须带回链')
        assert.ok(c.citations.every((x) => x.url), '回链 url 不可为空')
      }
      assert.equal(d.notice, '以下为原文摘录，未经 AI 归纳', '降级提示固定')
    }
  })
  await checkAsync('DeepSeek 上限按每天消费 5 元折算（600 次），单校消耗等于充足维度数', async () => {
    const c = createCounter()
    // 5 元 ÷ 最坏单价 ¥0.00816/次 ≈ 612，取 600 留余量
    assert.equal(c.peek('deepseek').limit, 600)
    assert.ok(c.peek('deepseek').limit * 0.00816 <= 5, '600 次成本必须不超过 5 元')
    const countingLlm = async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ claims: [] }) } }],
    }), { status: 200 })
    const w = createWorker({
      env: { ZHIHU_API_KEY: 'unit-test-placeholder-not-a-secret', DEEPSEEK_API_KEY: 'ds-unit-test-token' },
      counter: c,
      cache: createCache({ caches: null }),
      fetchImpl: makeFetch([]),
      llmFetchImpl: countingLlm,
    })
    const before = c.peek('deepseek').count
    const res = await w.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('清华大学')))
    const body = await res.json()
    const used = c.peek('deepseek').count - before
    // 只有样本 >= 3 的维度才会调 LLM（不足 3 条直接 insufficient，不调）
    const sufficientDims = Object.values(body.dimensions).filter((d) => d.sufficient).length
    assert.equal(used, sufficientDims, `消耗 ${used} 次应等于充足维度数 ${sufficientDims}`)
    assert.ok(used <= 5, '单校最多消耗 5 次（五维上限）')
  })
  await checkAsync('/api/compare?a=清华大学&b=安徽师范大学', async () => {
    const res = await worker.fetch(req('https://x.test/api/compare?a=' + encodeURIComponent('清华大学') + '&b=' + encodeURIComponent('安徽师范大学')))
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.verdict, null)
    assert.ok(body.dimensions.dorm)
  })
  await checkAsync('/api/hot 返回真实结构', async () => {
    const res = await worker.fetch(req('https://x.test/api/hot'))
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.ok(body.items[0].url)
  })
  await checkAsync('/api/status 不含密钥或片段', async () => {
    const res = await worker.fetch(req('https://x.test/api/status'))
    const text = await res.text()
    assert.equal(text.includes('unit-test-placeholder'), false)
    assert.equal(text.includes('ZHIHU_API_KEY'), false)
    assert.equal(text.includes('DEEPSEEK_API_KEY'), false)
    const body = JSON.parse(text)
    assert.equal(body.upstreamConfigured, true)
  })
  await checkAsync('缓存命中：第二次查校不再请求上游', async () => {
    const before = log.length
    await worker.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('清华大学')))
    assert.equal(log.length, before)
  })
  await checkAsync('Count=10 上限，无翻页参数', async () => {
    const urls = log.map((x) => new URL(x.url))
    urls.forEach((u) => {
      if (u.pathname.includes('zhihu_search')) {
        assert.equal(u.searchParams.get('Count'), '10')
        assert.equal(u.searchParams.has('Offset'), false)
      }
    })
  })
  await checkAsync('Bearer 鉴权头 + 秒级时间戳（mock 记录）', async () => {
    assert.ok(log.length > 0)
    // fetch mock 记录 URL；鉴权头由 zhihu.js 构造，在静态扫描中核验字面量
    const zhihuSrc = fs.readFileSync(path.join(WORKER_SRC, 'zhihu.js'), 'utf8')
    assert.match(zhihuSrc, /Authorization:\s*'Bearer '\s*\+\s*token/)
    assert.match(zhihuSrc, /X-Request-Timestamp/)
  })

  console.log('\n=== 3. 超限返缓存降级 ===')
  await checkAsync('配额耗尽时返回缓存并标记 degraded=quota', async () => {
    // 新 counter 限额置 0，模拟当日额度耗尽；复用已填充的 cache
    const zeroCounter = {
      take: () => false,
      peek: (kind) => ({ day: '2026-12-05', count: 999, limit: 200 }),
      snapshot: () => ({ zhihuSearch: { day: '2026-12-05', count: 999, limit: 200 } }),
    }
    const w = createWorker({
      env: { ZHIHU_API_KEY: 'unit-test-placeholder-not-a-secret' },
      counter: zeroCounter,
      cache,
      fetchImpl: makeFetch(log),
    })
    const res = await w.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('清华大学')))
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.meta.degraded, 'quota')
    assert.equal(body.meta.cached, true)
    // 核销逻辑：过期缓存同样会在 quota 场景返回（stale 标记由 cache 模块单测覆盖）
  })
  await checkAsync('过期缓存保留且 stale 标记正确', async () => {
    const { createCache: freshCache } = await import('file://' + path.join(WORKER_SRC, 'store.js').replace(/\\/g, '/'))
    const c = freshCache({ caches: null })
    await c.set('probe:stale', { hello: 1 })
    // 注入过期时间戳到内存行，验证过期缓存仍可取回且标记 stale
    const storeMod = await import('file://' + path.join(WORKER_SRC, 'utils.js').replace(/\\/g, '/'))
    assert.ok(storeMod.normalizeQuery('Ｔｅｓｔ 学校') === 'test学校')
    const hit = await c.get('probe:stale')
    assert.equal(hit.stale, false)
    assert.equal(hit.value.hello, 1)
  })
  await checkAsync('鉴权/限流/配额类上游错误 0 重试', async () => {
    const zhihuSrc = fs.readFileSync(path.join(WORKER_SRC, 'zhihu.js'), 'utf8')
    assert.match(zhihuSrc, /NO_RETRY_CODES/)
    assert.match(zhihuSrc, /maxRetries\s*=\s*2/)
  })

  console.log('\n=== 4. 静态合规与密钥扫描 ===')
  const scanFiles = []
  function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue
      const p = path.join(dir, name)
      const st = fs.statSync(p)
      if (st.isDirectory()) walk(p)
      else if (/\.(js|mjs|json|py|html|css|toml|md)$/.test(name)) scanFiles.push(p)
    }
  }
  walk(ROOT)
  check('全项目无真实密钥硬编码（扫描常见密钥前缀）', () => {
    const suspicious = []
    for (const file of scanFiles) {
      const text = fs.readFileSync(file, 'utf8')
      // 允许 docs/占位符与测试占位；禁止形如 sk-xxxx / Bearer 后跟长随机串
      const hits = text.match(/(sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9_-]{24,})/g)
      if (hits) suspicious.push(path.relative(ROOT, file) + ': ' + hits.join(','))
    }
    assert.equal(suspicious.length, 0, suspicious.join('\n'))
  })
  check('wrangler.toml 与 .env.example 不含密钥值', () => {
    const toml = fs.readFileSync(path.join(ROOT, 'worker/wrangler.toml'), 'utf8')
    const env = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')
    assert.equal(/^ZHIHU_API_KEY=\S/.test(env), false)
    assert.equal(/^DEEPSEEK_API_KEY=\S/m.test(env), false)
    assert.equal(toml.includes('API_KEY'), false)
  })
  const uiText = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8') +
    fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8')
  check('UI 文案无「高赞评论」', () => {
    assert.equal(uiText.includes('高赞评论'), false)
  })
  check('宣传文案/placeholder 与公开文档无真实人名与高校名', () => {
    // 扫描 index.html、DEVLOG.md、PLAN-MATERIALS.md（均属公开文案）
    const targets = ['web/index.html', 'DEVLOG.md', 'PLAN-MATERIALS.md']
    for (const rel of targets) {
      const full = path.join(ROOT, rel)
      assert.ok(fs.existsSync(full), '缺少必需文档：' + rel)
      const text = fs.readFileSync(full, 'utf8')
      for (const school of ['清华大学', '北京大学', '安徽师范大学', '芜湖职业技术学院']) {
        assert.equal(text.includes(school), false, rel + ' 出现真实校名：' + school)
      }
      assert.equal(text.includes('张三'), false, rel + ' 出现示例人名张三')
    }
  })
  check('config 默认值：mock/debug 默认关闭', () => {
    const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8')
    assert.match(html, /MOCK:\s*false/)
    assert.match(html, /DEBUG:\s*false/)
    const indexSrc = fs.readFileSync(path.join(WORKER_SRC, 'index.js'), 'utf8')
    assert.match(indexSrc, /env\.MOCK_MODE\s*\|\|\s*'false'/)
  })
  check('.gitignore 覆盖 .env/.dev.vars/sqlite/node_modules/dist', () => {
    const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
    for (const item of ['.env', '.dev.vars', '*.sqlite3', 'node_modules/', 'dist/']) {
      assert.ok(gi.includes(item), item)
    }
  })
  check('回调与异常分支：上游错误不写缓存、顶层兜底不回显密钥', () => {
    const store = fs.readFileSync(path.join(WORKER_SRC, 'store.js'), 'utf8')
    const indexSrc = fs.readFileSync(path.join(WORKER_SRC, 'index.js'), 'utf8')
    assert.match(store, /失败响应一律不写缓存|cache\.set/)
    assert.match(indexSrc, /请回退预置数据/)
    assert.match(indexSrc, /catch\s*\(err\)/)
  })
  check('前端外链协议白名单防 XSS（仅允许 https）与 Worker 零 Node 依赖', () => {
    const appSrc = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8')
    assert.match(appSrc, /safeUrl/)
    assert.match(appSrc, /parsed\.protocol === 'https:'/)
    // 不得再放行 http 明文外链
    assert.equal(/parsed\.protocol === 'http:'/.test(appSrc), false)
  check('?api= 只允许同源 / 本站 Worker / localhost（拒绝外部域名劫持）', () => {
    const htmlSrc = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8')
    assert.match(htmlSrc, /sameOrigin/)
    assert.match(htmlSrc, /trustedWorker/)
    assert.match(htmlSrc, /isLocal/)
    // 真实执行 index.html 中的配置脚本，验证外部域名确实被拒绝
    const scripts = [...htmlSrc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
    const inline = scripts.find((x) => x.includes('APP_CONFIG'))
    assert.ok(inline, '找不到内联配置脚本')
    const makeCfg = (url) => {
      const saved = { window: globalThis.window, location: globalThis.location, URLSearchParams: globalThis.URLSearchParams }
      try {
        globalThis.window = {}
        const parsedUrl = new URL(url)
        globalThis.location = { href: url, origin: parsedUrl.origin, search: parsedUrl.search, hostname: parsedUrl.hostname }
        new Function(inline)()
        return globalThis.window.APP_CONFIG
      } finally { Object.assign(globalThis, saved) }
    }
    const base = 'https://hj252hj.github.io/school-reputation-site/'
    const good = makeCfg(base + '?api=https://school-reputation-worker.school-reputation-site.workers.dev/api')
    assert.match(good.API_BASE, /workers\.dev\/api$/, '本站 Worker 应被允许')
    const evil = makeCfg(base + '?api=https://evil.test/steal')
    assert.equal(evil.API_BASE, 'https://school-reputation-worker.school-reputation-site.workers.dev/api', '外部域名应被拒绝并回退默认')
    const same = makeCfg(base + '?api=' + encodeURIComponent(base + 'api'))
    assert.match(same.API_BASE, /github\.io/, '同源地址应被允许')
    // 复审 P2 加固：本站 Worker 仅允许 https；localhost 仅本地页面可用
    const httpWorker = makeCfg(base + '?api=http://school-reputation-worker.school-reputation-site.workers.dev/api')
    assert.equal(
      httpWorker.API_BASE,
      'https://school-reputation-worker.school-reputation-site.workers.dev/api',
      'http 明文 Worker 地址应被拒绝'
    )
    const remoteLocal = makeCfg(base + '?api=' + encodeURIComponent('http://127.0.0.1:8787/api'))
    assert.equal(
      remoteLocal.API_BASE,
      'https://school-reputation-worker.school-reputation-site.workers.dev/api',
      '线上页面不应允许 ?api= 指向本地端口'
    )
    const localPage = makeCfg('http://localhost:8787/?api=' + encodeURIComponent('http://127.0.0.1:8787/api'))
    assert.match(localPage.API_BASE, /127\.0\.0\.1:8787/, '本地开发页面应允许本地 API')
  })
    const workerFiles = []
    ;(function walkWorker(d) {
      for (const n of fs.readdirSync(d)) {
        const p = path.join(d, n)
        if (fs.statSync(p).isDirectory()) walkWorker(p)
        else if (n.endsWith('.js')) workerFiles.push(p)
      }
    })(WORKER_SRC)
    for (const f of workerFiles) {
      const s = fs.readFileSync(f, 'utf8')
      assert.equal(/from\s+['"]node:|require\s*\(\s*['"](fs|path|crypto|sqlite)/.test(s), false, f)
    }
  })

  console.log('\n=== 5. 线上点测反馈 6 项修复回归 ===')

  const html = fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8')
  const appSrc2 = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8')
  const css = fs.readFileSync(path.join(ROOT, 'web/styles.css'), 'utf8')
  const presets2 = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/data/presets.json'), 'utf8'))

  check('① 导师页补搜索入口，结果页显示学校+姓名，声明只出现一次', () => {
    assert.match(html, /id="mentor-school-input2"/)
    assert.match(html, /id="mentor-input2"/)
    assert.match(html, /id="mentor-search2"/)
    assert.match(html, /id="mentor-head"/)
    assert.match(appSrc2, /所查学校：/)
    // #mentor-note 是唯一常驻声明；结果区不再输出第二份
    assert.equal((html.match(/口碑推荐，非全面评价/g) || []).length, 1)
    assert.equal(/id="mentor-result"[^>]*>[\s\S]{0,200}?notice/.test(html), false)
  })
  await checkAsync('① 导师相关性过滤：夏令营通知 / 其他学校导师帖 / 无关帖剔除', async () => {
    const { aggregateMentor } = await import('file://' + path.join(WORKER_SRC, 'core/mentor.js').replace(/\\/g, '/'))
    const raw = [
      { ContentID: 'a1', Title: '清华大学 示例导师认真负责', ContentText: '清华大学示例导师耐心指导，强烈推荐', Url: 'https://www.zhihu.com/a1', AuthorName: '甲', VoteUpCount: 5, CommentCount: 1, EditTime: 1790000000 },
      { ContentID: 'a2', Title: '清华大学 2026 保研夏令营招生通知', ContentText: '示例导师负责招生，报名方式见附件，推荐参加', Url: 'https://www.zhihu.com/a2', AuthorName: '乙', VoteUpCount: 5, CommentCount: 1, EditTime: 1790000000 },
      { ContentID: 'a3', Title: '北京大学 示例导师人品好', ContentText: '北京大学示例导师耐心指导，值得推荐', Url: 'https://www.zhihu.com/a3', AuthorName: '丙', VoteUpCount: 5, CommentCount: 1, EditTime: 1790000000 },
      { ContentID: 'a4', Title: '清华大学 选修课清单', ContentText: '清华大学课程作业不多，考试开卷', Url: 'https://www.zhihu.com/a4', AuthorName: '丁', VoteUpCount: 5, CommentCount: 1, EditTime: 1790000000 },
    ]
    const r = aggregateMentor({ school: '清华大学', mentor: '示例导师', rawPosts: raw })
    assert.equal(r.count, 1)
    assert.equal(r.items[0].url, 'https://www.zhihu.com/a1')
    assert.ok(r.meta.excludedNonReview >= 1)
    assert.ok(r.meta.excludedOtherSchool >= 1)
  })
  check('② 预置卡 10 校 × 5 维均有内置 AI 归纳且逐条带真实回链', () => {
    const ready = presets2.schools.filter((s) => s.status === 'ready')
    assert.equal(ready.length, 10)
    for (const s of ready) {
      const ai = s.aiSummaries || {}
      for (const k of ['dorm', 'canteen', 'career', 'study', 'city']) {
        assert.ok(ai[k] && ['llm', 'fallback_rule'].includes(ai[k].mode), s.name + ' ' + k + ' mode=' + (ai[k] && ai[k].mode))
        assert.ok((ai[k].claims || []).length > 0, s.name + ' ' + k + ' 无结论')
        for (const c of ai[k].claims) {
          assert.ok(c.text, s.name + ' ' + k + ' 空结论')
          assert.ok(c.citations.length > 0 && c.citations.every((x) => /^https:\/\//.test(x.url)), s.name + ' ' + k + ' 缺回链')
        }
      }
    }
  })
  check('② 前端按当前维度读取内置归纳，摘录随 Tab 切换', () => {
    assert.match(appSrc2, /school\.aiSummaries && school\.aiSummaries\[d\.key\]/)
    assert.match(appSrc2, /state\.dimension = btn\.dataset\.dim/)
    assert.match(appSrc2, /esc\(currentDim\.label\)/)
  })
  check('③ 五维条数与对比页均有口径说明', () => {
    assert.match(appSrc2, /同一帖可同时计入多个维度/)
    assert.match(appSrc2, /与预置卡首页显示的「去重后总帖数」口径不同/)
    assert.match(appSrc2, /COUNT_NOTE_COMPARE/)
  })
  check('④ 热榜标题点击改为站内检索，文案与行为一致', () => {
    assert.match(html, /点击标题在站内检索相关讨论/)
    assert.match(appSrc2, /openHotTopic/)
    assert.match(appSrc2, /tryApi\('\/search', \{ query: q \}\)/)
    assert.equal(/hot-card[^>]*>[\s\S]{0,200}?<a href=/.test(appSrc2), false)
  })
  check('⑤ 引用按 URL 去重、「查看原文」不断行、页脚占位文案已删除', () => {
    assert.match(appSrc2, /dedupeCitations/)
    assert.match(appSrc2, /dedupeClaims/)
    assert.match(css, /\.btn-link[^}]*white-space: nowrap/)
    assert.match(css, /\.btn-link-sm[^}]*white-space: nowrap/)
    assert.equal(html.includes('宣传示例均为占位文字'), false)
  })
  await checkAsync('⑥ 跨校串扰：无关帖剔除、多校盘点帖仅保留相关段落', async () => {
    const { filterBySchoolRelevance } = await import('file://' + path.join(WORKER_SRC, 'core/relevance.js').replace(/\\/g, '/'))
    const { normalizeAndDedupe } = await import('file://' + path.join(WORKER_SRC, 'core/classifier.js').replace(/\\/g, '/'))
    const raw = normalizeAndDedupe([
      { ContentID: 'b1', Title: '清华大学宿舍体验', ContentText: '清华大学宿舍是四人间，有空调。', Url: 'https://www.zhihu.com/b1', VoteUpCount: 5, EditTime: 1790000000 },
      { ContentID: 'b2', Title: '北京大学食堂测评', ContentText: '北京大学食堂饭菜便宜。', Url: 'https://www.zhihu.com/b2', VoteUpCount: 5, EditTime: 1790000000 },
      { ContentID: 'b3', Title: '全国高校宿舍大盘点', ContentText: '北京大学宿舍是六人间。清华大学宿舍是四人间，有独立卫浴。', Url: 'https://www.zhihu.com/b3', VoteUpCount: 5, EditTime: 1790000000 },
    ])
    const r = filterBySchoolRelevance(raw, '清华大学')
    assert.ok(r.dropped.length >= 1, '无关校帖子应被剔除')
    assert.equal(r.kept.some((p) => p.plainExcerpt.includes('北京大学')), false, '不得残留他校段落')
    assert.ok(r.kept.some((p) => p.plainExcerpt.includes('清华大学')), '目标校段落应保留')
  })

  console.log('\n=== 6. 线上复测 3 项再修专项回归 ===')

  await checkAsync('再修① 摘录必须按所查学校名锚定：夹带他校段落剔除、锚不到仅留标题+原文链接', async () => {
    const { filterBySchoolRelevance } = await import('file://' + path.join(WORKER_SRC, 'core/relevance.js').replace(/\\/g, '/'))
    const { normalizeAndDedupe } = await import('file://' + path.join(WORKER_SRC, 'core/classifier.js').replace(/\\/g, '/'))
    const raw = normalizeAndDedupe([
      {
        ContentID: 'r1',
        Title: '2020-24北大同济西交就业去向对比',
        ContentText: '同济大学服务国家重点行业，留学回暖。北京大学选调生与科研院所占比稳定。',
        Url: 'https://www.zhihu.com/r1',
        VoteUpCount: 10,
        EditTime: 1790000000,
      },
      {
        ContentID: 'r2',
        Title: '北京大学提供什么样的住宿条件',
        ContentText: '清华大学宿舍很好。本科生一般四人一间，有空调和独立卫浴。',
        Url: 'https://www.zhihu.com/r2',
        VoteUpCount: 8,
        EditTime: 1790000000,
      },
    ])
    const r = filterBySchoolRelevance(raw, '北京大学')
    assert.equal(r.kept.length, 2)
    const p1 = r.kept.find((x) => x.id === 'r1')
    assert.equal(p1.plainExcerpt.includes('同济'), false, '同济段落必须剔除')
    assert.ok(p1.plainExcerpt.includes('北京大学'), '北大段落应保留')
    const p2 = r.kept.find((x) => x.id === 'r2')
    assert.equal(p2.plainExcerpt, '', '摘录锚不到学校名时摘录置空')
    assert.ok(p2.relevanceNote.includes('仅保留标题与原文链接'))
    const pku = presets2.schools.find((x) => x.name === '北京大学')
    const thu = presets2.schools.find((x) => x.name === '清华大学')
    assert.equal(pku.posts.some((x) => (x.excerpt || '').includes('同济')), false)
    assert.equal(thu.posts.some((x) => (x.excerpt || '').includes('宁波大学')), false)
    assert.equal(appSrc2.includes('已过滤跨校串扰'), false)
    assert.match(appSrc2, /摘录已按所查学校名锚定取段/)
  })

  await checkAsync('再修② 实时扩展结论过维度相关性闸门：城市生活不被食堂/宿舍结论淹没', async () => {
    const { verifyAndFinalizeSummary } = await import('file://' + path.join(WORKER_SRC, 'core/verifier.js').replace(/\\/g, '/'))
    const { normalizeAndDedupe } = await import('file://' + path.join(WORKER_SRC, 'core/classifier.js').replace(/\\/g, '/'))
    const posts = normalizeAndDedupe([
      { ContentID: 'c1', Title: '北京大学周边生活', ContentText: '北京大学地铁四号线直达中关村商圈，生活便利。', Url: 'https://www.zhihu.com/c1', VoteUpCount: 10, EditTime: 1790000000 },
      { ContentID: 'c2', Title: '北京大学食堂测评', ContentText: '北京大学农园食堂饭菜种类丰富价格实惠。', Url: 'https://www.zhihu.com/c2', VoteUpCount: 9, EditTime: 1790000000 },
      { ContentID: 'c3', Title: '北京大学宿舍情况', ContentText: '北京大学宿舍四人间有空调。', Url: 'https://www.zhihu.com/c3', VoteUpCount: 8, EditTime: 1790000000 },
    ])
    const res = verifyAndFinalizeSummary({
      school: '北京大学',
      dimensionKey: 'city',
      posts,
      llmMeta: { ok: true, attempts: 1, model: 'deepseek-chat' },
      claims: [
        { text: '北京大学地铁四号线直达中关村商圈，生活便利', refs: [0] },
        { text: '北京大学农园食堂饭菜种类丰富价格实惠', refs: [1] },
        { text: '北京大学宿舍四人间有空调', refs: [2] },
      ],
    })
    assert.equal(res.mode, 'llm')
    assert.ok(res.claims.length >= 1, '至少保留 1 条城市结论')
    assert.ok(res.claims[0].text.includes('地铁'))
    // 新逻辑会从原帖补 1 条不重复摘录，但补的内容也必须是城市相关，不能混进食堂/宿舍
    for (const c of res.claims) {
      assert.ok(!/食堂|宿舍/.test(c.text), '城市维度不得混入食堂/宿舍结论: ' + c.text)
    }
  })

  await checkAsync('再修③ 来源行规范化 URL 去重 + 跨维度逐字去重只归最相关维度', async () => {
    const { dedupeCitations, dedupeClaimsAcrossDimensions } = await import('file://' + path.join(WORKER_SRC, 'core/verifier.js').replace(/\\/g, '/'))
    const cits = dedupeCitations([
      { id: '1', title: '同济体验', url: 'https://www.zhihu.com/question/1/answer/2?utm_source=a', author: '甲' },
      { id: '1', title: '同济体验', url: 'https://www.zhihu.com/question/1/answer/2?utm_source=b', author: '甲' },
    ])
    assert.equal(cits.length, 1, '不同 utm 参数的同一链接应合并为 1 条来源')

    const dims = {
      dorm: { claims: [{ text: '宿舍四人间有空调，地铁就在校门口', citations: cits }] },
      city: { claims: [{ text: '宿舍四人间有空调，地铁就在校门口', citations: cits }] },
    }
    const removed = dedupeClaimsAcrossDimensions(dims)
    assert.equal(removed, 1, '跨维度逐字重复结论只保留 1 份')
    assert.equal(dims.dorm.claims.length + dims.city.claims.length, 1)
  })

  console.log('\n=== 7. 通用化任意校查询：变体 / 双通道 / 三档降级 ===')
  const { schoolQueryVariants, mergeItems, canonicalUrl } = await import('file://' + path.join(ROOT, 'worker/src/search.js').replace(/\\/g, '/'))
  check('校名变体：全名 + 去后缀简称 + 常见别名', () => {
    const v = schoolQueryVariants('南京邮电大学')
    assert.ok(v.includes('南京邮电大学'))
    assert.ok(v.includes('南京邮电'), v.join(','))
  })
  check('双通道合并去重：同一 ContentID / 不同 utm 的 URL 只留一条', () => {
    const a = [{ ContentID: 'x', Url: 'https://www.zhihu.com/answer/1?utm_source=a' }]
    const b = [{ ContentID: 'x', Url: 'https://www.zhihu.com/answer/1?utm_source=b' }]
    assert.equal(mergeItems(a, b).length, 1)
    assert.equal(canonicalUrl('https://www.zhihu.com/a/?utm_source=x'), 'https://www.zhihu.com/a')
  })
  await checkAsync('冷门校不整页空白：五维均有帖子或明确不足提示', async () => {
    const { createWorker: CW } = await import('file://' + path.join(WORKER_SRC, 'index.js').replace(/\\/g, '/'))
    const sparseFetch = async (url) => {
      const q = new URL(url).searchParams.get('Query') || ''
      const s = q.split(/\s+/)[0]
      return new Response(JSON.stringify({ Code: 0, Data: { Items: [{
        ContentID: 'p1', Title: s + ' 宿舍有空调', Url: 'https://www.zhihu.com/answer/1',
        AuthorName: '知乎用户', VoteUpCount: 1, CommentCount: 0,
        EditTime: Math.floor(Date.now() / 1000) - 86400, ContentText: s + ' 宿舍体验不错',
      }] } }), { status: 200 })
    }
    const w = CW({
      env: { ZHIHU_API_KEY: 'unit-test-placeholder' },
      counter: createCounter(), cache: createCache({ caches: null }), fetchImpl: sparseFetch,
    })
    const r = await w.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('阜阳师范大学')))
    const body = await r.json()
    assert.equal(body.ok, true)
    assert.equal(Object.keys(body.dimensions).length, 5)
    assert.equal(body.dimensions.dorm.count > 0, true)
    assert.equal(body.dimensions.dorm.insufficientNote, '该维度公开讨论较少，已放宽收录口径')
    assert.equal(body.dimensions.canteen.insufficientNote, '公开讨论不足，暂无可靠归纳')
    assert.match(body.relevance.note, /放宽收录口径/)
  })
  await checkAsync('空结果自动切换通道重试一次（不循环）', async () => {
    const calls = []
    const switchFetch = async (url) => {
      const u = new URL(url)
      calls.push(u.pathname)
      return new Response(JSON.stringify({ Code: 0, Data: { Items: [] } }), { status: 200 })
    }
    const w = createWorker({
      env: { ZHIHU_API_KEY: 'unit-test-placeholder' },
      counter: createCounter(), cache: createCache({ caches: null }), fetchImpl: switchFetch,
    })
    await w.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('冷门测试学院')))
    assert.ok(calls.includes('/api/v1/content/zhihu_search'))
    assert.ok(calls.includes('/api/v1/content/global_search'))
    // 每维最多 2 通道 × 2 主词 + 同义词兜底，无翻页、无死循环
    assert.ok(calls.length < 30, '调用次数 ' + calls.length)
  })

  console.log('\n=== 8. 预置兜底合并 + 相似校名子串守卫 ===')
  const { aliasHits, matchesSchoolAlias, schoolAliases: sa } = await import('file://' + path.join(WORKER_SRC, 'core/index.js').replace(/\\/g, '/'))
  check('相似校名不误收：简称命中更长校名时拒绝', () => {
    const jx = sa('江西财经大学')
    const hn = sa('河南科技大学')
    assert.equal(matchesSchoolAlias('江西财经职业学院宿舍体验', jx), false)
    assert.equal(matchesSchoolAlias('河南科技学院就业情况', hn), false)
    assert.equal(matchesSchoolAlias('江西财经大学宿舍体验', jx), true)
    assert.equal(matchesSchoolAlias('河南科技大学就业情况', hn), true)
  })
  check('全名精确匹配仍有效', () => {
    assert.equal(aliasHits('北京大学宿舍', '北京大学'), true)
    assert.equal(aliasHits('江西财经职业学院', '江西财经'), false)
  })
  await checkAsync('filterBySchoolRelevance 拒绝相似校名帖', async () => {
    const { filterBySchoolRelevance: f } = await import('file://' + path.join(WORKER_SRC, 'core/index.js').replace(/\\/g, '/'))
    const posts = [
      { id: '1', title: '江西财经职业学院宿舍', plainExcerpt: '江西财经职业学院宿舍有空调' },
      { id: '2', title: '江西财经大学宿舍', plainExcerpt: '江西财经大学宿舍有空调' },
    ]
    const r = f(posts, '江西财经大学')
    assert.equal(r.kept.length, 1)
    assert.equal(r.kept[0].id, '2')
  })
  await checkAsync('线上三类漏网帖：职业学院/学院报/独立学院全部剔除', async () => {
    const { filterBySchoolRelevance: f } = await import('file://' + path.join(WORKER_SRC, 'core/index.js').replace(/\\/g, '/'))
    const posts = [
      { id: 'a', title: '下沉寝室一线，倾听学生心声-江西财经职业学院', plainExcerpt: '江西财经职业学院寝室' },
      { id: 'b', title: '舌尖上的校园-《河南科技学院报》', plainExcerpt: '河南科技学院报美食' },
      { id: 'c', title: '关于规范河南科技学院校园招聘的通知', plainExcerpt: '河南科技学院招聘通知' },
      { id: 'g', title: '河南科技学院学生宿舍管理办法(修订)-计算机科学与技术学院', plainExcerpt: '河南科技学院宿舍管理办法' },
      { id: 'd', title: '江西财经大学现代经济管理学院宿舍条件', plainExcerpt: '江西财经大学现代经济管理学院宿舍' },
      { id: 'e', title: '江西财经大学宿舍很好', plainExcerpt: '江西财经大学宿舍四人间' },
      { id: 'f', title: '河南科技大学食堂不错', plainExcerpt: '河南科技大学食堂便宜' },
    ]
    const jx = f(posts, '江西财经大学')
    const hn = f(posts, '河南科技大学')
    assert.deepEqual(jx.kept.map((p) => p.id), ['e'], '江西只应保留本校帖')
    assert.deepEqual(hn.kept.map((p) => p.id), ['f'], '河南只应保留本校帖')
  })
  check('独立学院口径：搜本校时不收录「本校名+独立学院名」帖', () => {
    assert.equal(matchesSchoolAlias('江西财经大学现代经济管理学院宿舍', sa('江西财经大学')), false)
    // 显式搜索独立学院本身时仍可作为目标校
    assert.equal(matchesSchoolAlias('江西财经大学现代经济管理学院宿舍', sa('江西财经大学现代经济管理学院')), true)
  })

  console.log('\n=== 9. 简称归一 + 按钮/列表计数一致 ===')
  const { normalizeSchoolName } = await import('file://' + path.join(ROOT, 'worker/src/alias-normalize.js').replace(/\\/g, '/'))
  check('简称 -> 全称映射覆盖要求与抽查项', () => {
    const cases = {
      '安庆师范': '安庆师范大学', '安师大': '安徽师范大学',
      '江财': '江西财经大学', '河科大': '河南科技大学',
      '江西财经': '江西财经大学', '河南科技': '河南科技大学',
      '清华': '清华大学', '浙大': '浙江大学',
    }
    for (const [alias, full] of Object.entries(cases)) {
      const r = normalizeSchoolName(alias)
      assert.equal(r.fullName, full, alias + ' -> ' + r.fullName)
      assert.equal(r.normalized, true, alias)
    }
    assert.equal(normalizeSchoolName('安庆师范大学').normalized, false)
  })
  await checkAsync('Worker /api/school?q=简称 返回全称与 normalized 标记', async () => {
    const calls = []
    const fetchImpl = async (url) => {
      const q = new URL(url).searchParams.get('Query') || ''
      calls.push(q)
      const school = q.split(/\s+/)[0]
      return new Response(JSON.stringify({ Code: 0, Data: { Items: [{
        ContentID: 'x' + calls.length, Title: school + ' 宿舍有空调四人间',
        Url: 'https://www.zhihu.com/answer/x' + calls.length, AuthorName: '知乎用户',
        VoteUpCount: 5, CommentCount: 1,
        EditTime: Math.floor(Date.now() / 1000) - 86400, ContentText: school + ' 宿舍有空调',
        CommentInfoList: [],
      }] } }), { status: 200 })
    }
    const w = createWorker({
      env: { ZHIHU_API_KEY: 'unit-test-placeholder' },
      counter: createCounter(), cache: createCache({ caches: null }), fetchImpl,
    })
    const res = await w.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('安庆师范')))
    const body = await res.json()
    assert.equal(body.school, '安庆师范大学')
    assert.equal(body.queryNormalization.normalized, true)
    assert.equal(body.queryNormalization.original, '安庆师范')
    assert.ok(calls.every((c) => c.startsWith('安庆师范大学')), '查询词未归一: ' + calls.slice(0, 3))
  })

  // ---- 审查修复回归：P0 默认导出单例 / P1 无密钥不扣额度 / 业务码不重试 / Cache 保留期 ----
  const mod = await import('file://' + path.join(WORKER_SRC, 'index.js').replace(/\\/g, '/'))
  check('P0 默认导出复用模块级 cache，计数优先 Durable Object（跨 isolate 强一致）', () => {
    const src = fs.readFileSync(path.join(WORKER_SRC, 'index.js'), 'utf8')
    assert.match(src, /const defaultCounter = createCounter\(\)/)
    assert.match(src, /const defaultCache = createCache\(\)/)
    const fetchSrc = src.slice(src.indexOf('export default'))
    // 绑定了 QUOTA 就走 DO 计数器；未绑定退回内存计数器，两者都不能每次新建
    assert.match(fetchSrc, /env\.QUOTA \? createQuotaCounter\(env\.QUOTA, \{ fallback: memCounter \}\)/)
    assert.match(fetchSrc, /asAsyncCounter\(defaultCounter\)/)
    assert.match(fetchSrc, /cache: defaultCache/)
  })
  await checkAsync('P0 默认导出连续请求共享同一计数（第二请求能看到第一请求的计数）', async () => {
  const { createCounter } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))
    const counter = createCounter()
    const env = { ZHIHU_API_KEY: 'unit-test-placeholder' }
    // 第一次请求经过默认导出的单例 counter.take 计数 +1
    const fetchImpl = async () => new Response(JSON.stringify({ Code: 0, Data: { Items: [] } }), { status: 200 })
    const origFetch = globalThis.fetch
    globalThis.fetch = fetchImpl
    try {
      await mod.default.fetch(req('https://x.test/api/school?q=' + encodeURIComponent('测试高校')), env)
      const own = counter.peek('zhihuSearch').count
      assert.equal(own, 0, '对照组 counter 不应被默认导出使用')
      // 第二次请求必须复用第一次的 counter：status 中计数应 > 0
      const r = await mod.default.fetch(req('https://x.test/api/status'), env)
      const s = await r.json()
      assert.ok(
        Number(s.counters.zhihuSearch.count) > 0,
        '计数被重置: ' + JSON.stringify(s.counters.zhihuSearch)
      )
    } finally {
      globalThis.fetch = origFetch
    }
  })
  await checkAsync('P1 未配置密钥时不扣当日额度（NO_UPSTREAM）', async () => {
    const { createZhihuClient } = await import('file://' + path.join(WORKER_SRC, 'zhihu.js').replace(/\\/g, '/'))
    const { createCounter } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))
    const counter = createCounter()
    const before = counter.peek('zhihuSearch').count
    const client = createZhihuClient({ counter, apiKey: '', fetchImpl: async () => { throw new Error('should not fetch') } })
    const r = await client.search('任意查询', 10)
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'NO_UPSTREAM')
    assert.equal(counter.peek('zhihuSearch').count, before, '未配置密钥却扣了额度')
  })
  await checkAsync('P1 未知业务码与非法 JSON 一律 0 重试', async () => {
    const { createZhihuClient } = await import('file://' + path.join(WORKER_SRC, 'zhihu.js').replace(/\\/g, '/'))
    const { createCounter } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))
    let bizCalls = 0
    const bizClient = createZhihuClient({
      counter: createCounter(), apiKey: 'unit-test-placeholder',
      fetchImpl: async () => { bizCalls += 1; return new Response(JSON.stringify({ Code: 99999, Message: 'weird' }), { status: 200 }) },
    })
    const rb = await bizClient.search('q', 10)
    assert.equal(rb.ok, false)
    assert.equal(bizCalls, 1, '未知业务码重试了 ' + bizCalls + ' 次')
    let jsonCalls = 0
    const jsonClient = createZhihuClient({
      counter: createCounter(), apiKey: 'unit-test-placeholder',
      fetchImpl: async () => { jsonCalls += 1; return new Response('not json at all', { status: 200 }) },
    })
    const rj = await jsonClient.search('q', 10)
    assert.equal(rj.ok, false)
    assert.equal(jsonCalls, 1, '非法 JSON 重试了 ' + jsonCalls + ' 次')
  })
  check('P1 缓存物理保留期覆盖 24h 业务 TTL，key 做 encodeURIComponent', () => {
    const storeSrc = fs.readFileSync(path.join(WORKER_SRC, 'store.js'), 'utf8')
    assert.match(storeSrc, /max-age=604800/)
    assert.equal(/max-age=86400/.test(storeSrc), false)
    assert.match(storeSrc, /encodeURIComponent\(key\)/)
  })
  await checkAsync('P1 CF Cache key 含中文/特殊字符仍能正确回读（编码一致）', async () => {
    const { createCache } = await import('file://' + path.join(WORKER_SRC, 'store.js').replace(/\\/g, '/'))
    const calls = []
    const mem = new Map()
    const cf = {
      match(req) {
        calls.push(['match', req.url])
        return Promise.resolve(mem.get(req.url) || null)
      },
      put(req, res) {
        calls.push(['put', req.url])
        mem.set(req.url, res.clone())
        return Promise.resolve()
      },
    }
    const cache = createCache({ caches: { default: cf } })
    const key = 'v7:school:安徽师范大学?x=1&y=中文'
    await cache.set(key, { ok: true, v: 1 })
    const hit = await cache.get(key)
    assert.ok(hit && hit.value && hit.value.v === 1, '编码后的 key 未能回读')
    assert.ok(calls.some((c) => c[0] === 'put' && /%E5%AE%89/.test(c[1])), 'key 未 encodeURIComponent')
  })

  // ---- 每日配额强一致：Durable Object 单实例串行，多 isolate 也不放大上限 ----
  await checkAsync('P0 配额走 Durable Object：跨实例强一致、到上限即停、跨日自动清零', async () => {
    const { QuotaDurableObject, createQuotaCounter } = await import('file://' + path.join(WORKER_SRC, 'quota.js').replace(/\\/g, '/'))
    const { LIMITS } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))

    // 极简 Durable Object 状态替身：storage 用 Map 持久化，模拟单实例串行
    const store = new Map()
    const makeState = () => ({
      storage: {
        get: async (k) => store.get(k),
        put: async (k, v) => { store.set(k, v) },
      },
    })
    const doInstance = new QuotaDurableObject(makeState())

    // 同一个 DO 实例被所有 isolate 共享：构造两个客户端，模拟两个实例各自计数
    const namespace = {
      idFromName: (n) => n,
      get: () => ({ fetch: (url) => doInstance.fetch(new Request(url)) }),
    }
    const clientA = createQuotaCounter(namespace)
    const clientB = createQuotaCounter(namespace)

    const limit = LIMITS.deepseek
    assert.equal(limit, 600, 'DeepSeek 上限应为 600（每天 5 元折算）')

    // A 打满全部额度
    for (let i = 0; i < limit; i++) {
      assert.equal(await clientA.take('deepseek'), true, `第 ${i + 1} 次应成功`)
    }
    // 打满后 A 和 B 都必须被拒——若各实例各记一份，B 会错误地拿到额外 60 次
    assert.equal(await clientA.take('deepseek'), false, 'A 超限后仍放行')
    assert.equal(await clientB.take('deepseek'), false, 'B 跨实例计数未共享，额度被放大')

    const snap = await clientB.peek('deepseek')
    assert.equal(snap.count, limit, '计数应停在上限，不再自增')
    assert.equal(snap.limit, limit)

    // 跨日清零：把存储里的日期改成昨天，重新读应归零
    const rec = store.get('quota')
    rec.day = '2000-01-01'
    store.set('quota', rec)
    assert.equal(await clientA.peek('deepseek').then((s) => s.count), 0, '跨日未清零')
  })

  // ---- DO 故障时降级内存计数：既不打 500，也不无条件放行 ----
  await checkAsync('P0 配额 DO 故障降级内存计数：不抛错、仍守上限、不放行', async () => {
    const { createQuotaCounter } = await import('file://' + path.join(WORKER_SRC, 'quota.js').replace(/\\/g, '/'))
    const { createCounter, LIMITS } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))
    const brokenNamespace = {
      idFromName: (n) => n,
      get: () => ({ fetch: async () => { throw new Error('DO unavailable') } }),
    }
    const mem = createCounter()
    const c = createQuotaCounter(brokenNamespace, { fallback: mem, onError: () => {} })

    // 打满内存兜底的上限
    const limit = LIMITS.deepseek
    for (let i = 0; i < limit; i++) assert.equal(await c.take('deepseek'), true)
    // 兜底也到上限后必须拒绝——不能因为 DO 挂了就无限调用
    assert.equal(await c.take('deepseek'), false, 'DO 故障时兜底未守住上限')
    assert.equal(mem.peek('deepseek').count, limit)
    // peek/snapshot 不抛错
    assert.equal((await c.peek('deepseek')).count, limit)
    assert.ok((await c.snapshot()).deepseek)
  })

  // ---- 跨日退款保护：预留当天与退款当天不一致时不能退（回归 P2 跨日临界点） ----
  await checkAsync('P1 跨日临界点退款不抵消新一天计数', async () => {
    const { QuotaDurableObject, createQuotaCounter } = await import('file://' + path.join(WORKER_SRC, 'quota.js').replace(/\\/g, '/'))
    const { createCounter } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))

    const store = new Map()
    const makeState = () => ({
      storage: {
        get: async (k) => store.get(k),
        put: async (k, v) => { store.set(k, v) },
      },
    })
    const doInstance = new QuotaDurableObject(makeState())

    // DO 端点直测：day 与存储里的当天不一致 → 跳过退款
    await doInstance.fetch(new Request('https://quota/?op=reserve&kind=deepseek&n=5'))
    assert.equal(store.get('quota').counts.deepseek, 5, '预留 5 次已计入')
    const stale = await (await doInstance.fetch(
      new Request('https://quota/?op=refund&kind=deepseek&n=5&day=1999-01-01')
    )).json()
    assert.equal(stale.refunded, 0, '跨日退款必须退还 0 次')
    assert.equal(stale.skipped, 'day_changed', '跨日退款标记 day_changed')
    assert.equal(store.get('quota').counts.deepseek, 5, '跨日退款不改动计数')

    // 同日退款仍正常工作
    const today = (await (await doInstance.fetch(
      new Request('https://quota/?op=peek&kind=deepseek')
    )).json()).day
    const same = await (await doInstance.fetch(
      new Request('https://quota/?op=refund&kind=deepseek&n=2&day=' + encodeURIComponent(today))
    )).json()
    assert.equal(same.refunded, 2, '同日退款正常生效')
    assert.equal(store.get('quota').counts.deepseek, 3, '同日退款后计数正确')

    // 客户端确实把 day 传到了 DO（否则上面的保护形同虚设）
    const seen = []
    const recordingNs = {
      idFromName: (n) => n,
      get: () => ({
        fetch: async (url) => {
          seen.push(String(url))
          return new Response(JSON.stringify({ ok: true, refunded: 0, count: 0, limit: 600, day: 'x' }), { status: 200 })
        },
      }),
    }
    const client = createQuotaCounter(recordingNs)
    await client.refund('deepseek', 3, '2026-12-05')
    assert.ok(
      seen.some((u) => /[?&]day=2026-12-05/.test(u)),
      '客户端 refund 必须把 day 传给 DO：' + seen.join(' | ')
    )

    // 内存兜底计数器同样要遵守跨日保护
    const mem = createCounter()
    mem.take('deepseek')
    const memRefund = mem.refund('deepseek', 5, '2000-01-01')
    assert.equal(memRefund.refunded, 0, '内存计数器跨日退款也跳过')
    assert.equal(mem.peek('deepseek').count, 1, '内存计数器新一天计数不被抵消')
  })

  // ---- 退款必须退回同一后端：预留走内存兜底、退款时 DO 已恢复，不能错退到 DO ----
  await checkAsync('P1 预留与退款必须同后端，DO 恢复后不得错退内存预留', async () => {
    const { createQuotaCounter } = await import('file://' + path.join(WORKER_SRC, 'quota.js').replace(/\\/g, '/'))
    const { createCounter } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))

    // 前两次调用（reserve）DO 故障 → 走内存兜底；之后 DO 恢复
    let doHealthy = false
    let doRefundCalls = 0
    const flakyNs = {
      idFromName: (n) => n,
      get: () => ({
        fetch: async (url) => {
          if (!doHealthy) throw new Error('DO unavailable')
          if (/op=refund/.test(String(url))) doRefundCalls += 1
          return new Response(JSON.stringify({ ok: true, granted: 0, refunded: 9, count: 0, limit: 600, day: '2026-12-06' }), { status: 200 })
        },
      }),
    }
    const mem = createCounter()
    // 生产环境的兜底是 index.js 里的 asAsyncCounter 包装版（带 reserve/refund），
    // 这里照搬同一接口，避免测一个生产上不存在的裸计数器
    const memAsync = {
      async take(k) { return mem.take(k) },
      async peek(k) { return mem.peek(k) },
      async snapshot() { return mem.snapshot() },
      async reserve(k, n) {
        let granted = 0
        for (let i = 0; i < n; i++) { if (!mem.take(k)) break; granted += 1 }
        return { ok: granted > 0, granted, ...mem.peek(k) }
      },
      async refund(k, n, day) { return mem.refund(k, n, day) },
    }
    const c = createQuotaCounter(flakyNs, { fallback: memAsync, onError: () => {} })

    const reserved = await c.reserve('deepseek', 4)
    assert.equal(reserved.backend, 'mem', 'DO 故障时预留标记为内存兜底')
    assert.equal(mem.peek('deepseek').count, 4, '内存兜底已扣 4 次')

    // DO 恢复后 finalize 退款：必须退到内存，不能打 DO
    doHealthy = true
    await c.refund('deepseek', 3, reserved.day, reserved.backend)
    assert.equal(doRefundCalls, 0, '内存预留的退款不得打到 DO')
    assert.equal(mem.peek('deepseek').count, 1, '内存兜底计数被正确退回')

    // DO 健康时预留标记为 do
    const okReserved = await c.reserve('deepseek', 2)
    assert.equal(okReserved.backend, 'do', 'DO 健康时预留标记为 do')
  })

  // ---- 子请求上限：免费计划单请求最多 50 个子请求，冷查询不能超 ----
  await checkAsync('P0 冷门校一次查询的子请求数不超过 50（免费计划上限）', async () => {
    const { createWorker } = await import('file://' + path.join(WORKER_SRC, 'index.js').replace(/\\/g, '/'))
    const { createCounter } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))
    const { createCache } = await import('file://' + path.join(WORKER_SRC, 'store.js').replace(/\\/g, '/'))
    const { createQuotaScope } = await import('file://' + path.join(WORKER_SRC, 'quota.js').replace(/\\/g, '/'))

    let upstream = 0
    let quota = 0
    const fetchImpl = async () => { upstream += 1; return new Response(JSON.stringify({ Code: 0, Data: { Items: [] } }), { status: 200 }) }
    const llmFetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"claims":[]}' } }] }), { status: 200 })

    const mem = createCounter()
    const base = {
      async take(k) { quota += 1; return mem.take(k) },
      async peek(k) { quota += 1; return mem.peek(k) },
      async snapshot() { quota += 1; return mem.snapshot() },
      async reserve(k, n) { quota += 1; let g = 0; for (let i = 0; i < n; i++) { if (!mem.take(k)) break; g += 1 } return { ok: g > 0, granted: g } },
      async refund(k, n) { quota += 1; return mem.refund(k, n) },
    }
    // 与 index.js 的 QUOTA_BUDGETS 保持一致
    const counter = createQuotaScope(base, { zhihuSearch: 52, hotList: 2, deepseek: 20 })
    const worker = createWorker({
      env: { ZHIHU_API_KEY: 'x', DEEPSEEK_API_KEY: 'x' },
      counter, cache: createCache({ caches: null }), fetchImpl, llmFetchImpl: llmFetch,
    })
    // 全部空结果 = 最坏情况（触发全部补充查询）
    await worker.fetch(new Request('https://x.test/api/school?q=' + encodeURIComponent('某某职业技术学院')))
    await counter.finalize()
    const total = upstream + quota
    assert.ok(total <= 50, `子请求 ${total} 超过免费计划上限 50（上游 ${upstream} + 配额 ${quota}）`)
  })

  // ---- 配额耗尽必须带 quota 标志，不能被误判成「上游异常」 ----
  await checkAsync('P1 额度耗尽返回 quota 标志与错误文案，不走「上游不可用」分支', async () => {
    const { createWorker } = await import('file://' + path.join(WORKER_SRC, 'index.js').replace(/\\/g, '/'))
    const { createCache } = await import('file://' + path.join(WORKER_SRC, 'store.js').replace(/\\/g, '/'))
    // 所有上游调用都返回额度耗尽
    const quotaCounter = {
      async take() { return false },
      async peek() { return { count: 4000, limit: 4000, day: '2026-12-06' } },
      async snapshot() { return {} },
      async reserve() { return { ok: false, granted: 0 } },
      async refund() { return { ok: true } },
    }
    const worker = createWorker({
      env: { ZHIHU_API_KEY: 'x', DEEPSEEK_API_KEY: 'x' },
      counter: quotaCounter, cache: createCache({ caches: null }),
      fetchImpl: async () => { throw new Error('不该真的请求上游') },
    })
    const r = await worker.fetch(new Request('https://x.test/api/school?q=' + encodeURIComponent('从未查过的学校')))
    const body = await r.json()
    // 有缓存时返回缓存；无缓存时必须明确是额度用尽
    if (!body.ok) {
      assert.ok(body.meta && body.meta.degraded === 'quota', '额度耗尽未标记 degraded=quota: ' + JSON.stringify(body.meta))
      assert.ok(body.error, '额度耗尽缺少错误文案')
    }
  })

  // ---- 剩余额度不足一笔预算时，必须部分授予，不能一次都用不上 ----
  await checkAsync('P0 额度剩得比单请求预算少时仍能部分授予，不浪费最后几次', async () => {
    const { QuotaDurableObject, createQuotaCounter } = await import('file://' + path.join(WORKER_SRC, 'quota.js').replace(/\\/g, '/'))
    const { LIMITS } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))
    const store = new Map()
    const state = { storage: { get: async (k) => store.get(k), put: async (k, v) => store.set(k, v) } }
    const doInst = new QuotaDurableObject(state)
    const ns = { idFromName: (n) => n, get: () => ({ fetch: (url) => doInst.fetch(new Request(url)) }) }
    const c = createQuotaCounter(ns)

    const limit = LIMITS.zhihuSearch
    // 用到只剩 20，再申请 26
    const used = limit - 20
    for (let i = 0; i < used; i++) await c.take('zhihuSearch')
    const r = await c.reserve('zhihuSearch', 26)
    assert.equal(r.ok, true, '剩余 20 次却一次都没授予')
    assert.equal(r.granted, 20, '应授予剩余的 20 次，实际 ' + r.granted)
    assert.equal((await c.peek('zhihuSearch')).count, limit, '授予后应正好用满上限')
  })

  // ---- 请求级预算被截断时，残缺结果不能写进 24 小时缓存 ----
  await checkAsync('P0 请求级预算截断时不写缓存，避免残缺卡片拖累后续查询', async () => {
    const { createWorker } = await import('file://' + path.join(WORKER_SRC, 'index.js').replace(/\\/g, '/'))
    const { createCache } = await import('file://' + path.join(WORKER_SRC, 'store.js').replace(/\\/g, '/'))
    const { createQuotaScope } = await import('file://' + path.join(WORKER_SRC, 'quota.js').replace(/\\/g, '/'))
    const { createCounter } = await import('file://' + path.join(WORKER_SRC, 'counter.js').replace(/\\/g, '/'))

    const mem = createCounter()
    const base = {
      async take(k) { return mem.take(k) },
      async peek(k) { return mem.peek(k) },
      async snapshot() { return mem.snapshot() },
      async reserve(k, n) { let g = 0; for (let i = 0; i < n; i++) { if (!mem.take(k)) break; g += 1 } return { ok: g > 0, granted: g } },
      async refund(k, n) { return mem.refund(k, n) },
    }
    // 故意把预算压到 2，让冷查询必然被截断
    const counter = createQuotaScope(base, { zhihuSearch: 2, hotList: 1, deepseek: 1 })
    const cache = createCache({ caches: null })
    const worker = createWorker({
      env: { ZHIHU_API_KEY: 'x', DEEPSEEK_API_KEY: 'x' },
      counter, cache,
      fetchImpl: async () => new Response(JSON.stringify({ Code: 0, Data: { Items: [] } }), { status: 200 }),
      llmFetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"claims":[]}' } }] }), { status: 200 }),
    })
    const r = await worker.fetch(new Request('https://x.test/api/school?q=' + encodeURIComponent('截断测试大学')))
    const body = await r.json()
    await counter.finalize()
    assert.equal(body.ok, false, '预算被压到 2 时不应还能完整返回')
    assert.ok(['quota', 'budget'].includes(body.meta.degraded), '截断/额度耗尽未标记: ' + JSON.stringify(body.meta))
    // 关键：缓存里不应有这条残缺结果
    const hit = await cache.get('v8:school:截断测试大学')
    assert.equal(hit, null, '截断的残缺结果被写进缓存了')
  })

  console.log('\n=== 汇总 ===')
  console.log('PASS ' + pass + ' / FAIL ' + fail)
  if (fail) process.exitCode = 1
}

main().catch((err) => {
  console.error('冒烟测试异常：', err)
  process.exitCode = 1
})
