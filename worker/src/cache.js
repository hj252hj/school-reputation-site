// 24h 缓存：Cloudflare Cache API（免费零绑定）+ 本地内存回退（Node 测试用）。
// 归纳结果随帖子数据一起缓存；失败响应一律不写缓存。
export { createCache } from './store.js'
