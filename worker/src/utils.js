// 查询词归一化：去空白、小写、全角转半角；北京时间日界。
export function normalizeQuery(value) {
  return String(value || '')
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/　/g, ' ')
    .replace(/\s+/g, '')
    .toLowerCase()
}

export function beijingDay(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}
