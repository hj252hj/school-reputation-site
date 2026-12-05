// 学校别名归一化：简称 -> 全称。只做确定性映射，不猜测、不编造。
// 目录来源：项目内置的已知学校名单（真实预置 10 校 + 12 校抽测院校）。
// 规则：去「大学/学院/职业技术学院/师范大学/理工大学/财经大学/医科大学」等后缀，
//       以及「师范/理工/财经/医科/科技/工业/交通/农业」+ 大 的常见简称形式。

const KNOWN_SCHOOLS = [
  // 预置十校
  '清华大学', '安徽师范大学', '芜湖职业技术学院', '北京大学', '浙江大学',
  '复旦大学', '南京大学', '上海交通大学', '武汉大学', '华中科技大学',
  // 12 校抽测
  '安徽理工大学', '阜阳师范大学', '郑州大学', '哈尔滨工业大学', '深圳大学',
  '南京邮电大学', '西安电子科技大学', '成都理工大学', '江西财经大学',
  '浙江传媒学院', '河南科技大学', '安庆师范大学',
  // 线上复测常见校
  '同济大学', '宁波大学', '中国科学技术大学',
]

// 显式简称：消除「安庆师范 / 安师大 / 江财 / 河科大」等歧义
const EXPLICIT = {
  安庆师范: '安庆师范大学', 安师大: '安徽师范大学', 江财: '江西财经大学',
  河科大: '河南科技大学', 芜职: '芜湖职业技术学院', 同济: '同济大学',
  清华: '清华大学', 北大: '北京大学', 浙大: '浙江大学', 复旦: '复旦大学',
  南大: '南京大学', 上交: '上海交通大学', 武大: '武汉大学', 华科: '华中科技大学',
  哈工大: '哈尔滨工业大学', 西电: '西安电子科技大学', 南邮: '南京邮电大学',
  中科大: '中国科学技术大学',
}

const SUFFIXES = [
  '职业技术学院', '职业学院', '科学技术大学', '理工大学', '师范大学', '科技大学',
  '财经大学', '医科大学', '交通大学', '工业大学', '农业大学', '传媒学院',
  '大学', '学院',
]

/** 为单个学校生成所有可归一到它的简称 */
function aliasesOf(name) {
  const out = new Set([name])
  for (const suf of SUFFIXES) {
    if (name.length > suf.length + 1 && name.endsWith(suf)) {
      const stem = name.slice(0, name.length - suf.length)
      out.add(stem)
      // 「XX师范」→「XX师大」，「XX科技」→「XX科大」等
      if (/大学$/.test(suf) && stem.length >= 2) out.add(stem.slice(0, -1) + '大')
    }
  }
  for (const [alias, full] of Object.entries(EXPLICIT)) {
    if (full === name) out.add(alias)
  }
  return Array.from(out)
}

const INDEX = new Map()
for (const school of KNOWN_SCHOOLS) {
  for (const alias of aliasesOf(school)) {
    // 只保留 >=2 字简称，避免「大」等单字误命中
    if (alias.length < 2) continue
    // 一个简称若对应多所（如「师范」），不纳入映射
    if (INDEX.has(alias) && INDEX.get(alias) !== school) {
      INDEX.set(alias, null)
      continue
    }
    if (!INDEX.has(alias)) INDEX.set(alias, school)
  }
}

/**
 * 将用户输入归一为全称。
 * @returns {{ fullName: string, original: string, normalized: boolean }}
 */
export function normalizeSchoolName(input) {
  const original = String(input || '').trim()
  if (!original) return { fullName: '', original, normalized: false }
  const full = INDEX.get(original)
  if (full && full !== original) {
    return { fullName: full, original, normalized: true }
  }
  return { fullName: original, original, normalized: false }
}

/** 供测试/调试：返回某个简称的归一结果或 null */
export function lookupAlias(alias) {
  return INDEX.get(String(alias || '').trim()) || null
}
