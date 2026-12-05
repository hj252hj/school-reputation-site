/**
 * fixtures.mjs —— 测试夹具：只读 zhihu_cache.sqlite3，按 cache_key 抽三校真实数据。
 *
 * 严禁联网。只用 Node 内置 node:sqlite（Node >= 22.5）。
 * 缓存 key 的算法与 zhihu_probe/probe.py 完全一致：
 *   sha256(label + "|" + " ".join(argv))
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const CACHE_DB = "C:/Users/31656/Desktop/dsh/日常/zhihu_probe/zhihu_cache.sqlite3";

export const SCHOOLS = ["清华大学", "安徽师范大学", "芜湖职业技术学院"];
export const TOPICS = ["宿舍", "食堂", "就业"];

export function probeKey(school, topic) {
  const q = `${school} ${topic}`;
  const label = "知乎搜索-" + q;
  const argv = ["search", "zhihu", "--query", q, "--count", "10"];
  return createHash("sha256").update(label + "|" + argv.join(" "), "utf8").digest("hex");
}

let _db = null;
function db() {
  if (_db) return _db;
  if (!existsSync(CACHE_DB)) throw new Error("缓存库不存在: " + CACHE_DB);
  _db = new DatabaseSync(CACHE_DB, { readOnly: true });
  return _db;
}

/** 读某校某主题的真实 Items 数组 */
export function loadItems(school, topic) {
  const key = probeKey(school, topic);
  const row = db().prepare("SELECT payload FROM resp WHERE cache_key = ?").get(key);
  if (!row) throw new Error(`缓存缺失: ${school}/${topic} key=${key}`);
  const parsed = JSON.parse(row.payload);
  return (parsed.Data && parsed.Data.Items) || [];
}

/** 读三校 × 三主题全部 Items */
export function loadAll() {
  const out = {};
  for (const s of SCHOOLS) {
    out[s] = {};
    for (const t of TOPICS) out[s][t] = loadItems(s, t);
  }
  return out;
}

/** 某校全部 Items（9 主题拼接，天然含重复 id 用于测去重） */
export function loadSchoolPosts(school) {
  return TOPICS.flatMap((t) => loadItems(school, t));
}

/** 关闭连接 */
export function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

/* ------------------------------------------------------------ mock fetch 工厂 */

/** 构造一个返回指定 JSON 的 mock fetch（记录调用次数） */
export function mockFetchJson(contentObj, { status = 200 } = {}) {
  const state = { calls: 0 };
  const fn = async () => {
    state.calls++;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(contentObj) } }] }),
    };
  };
  fn.state = state;
  return fn;
}

/** 构造一个返回原始 content 字符串的 mock fetch（测非法 JSON） */
export function mockFetchRaw(content, { status = 200 } = {}) {
  const state = { calls: 0 };
  const fn = async () => {
    state.calls++;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
    };
  };
  fn.state = state;
  return fn;
}

/** 构造一个固定状态码的错误 mock */
export function mockFetchStatus(status) {
  const state = { calls: 0 };
  const fn = async () => {
    state.calls++;
    return { ok: false, status, text: async () => JSON.stringify({ error: "boom" }) };
  };
  fn.state = state;
  return fn;
}

/** 构造一个永不 resolve、但响应 abort 的 mock（测超时） */
export function mockFetchHang() {
  const state = { calls: 0 };
  const fn = (url, init) => {
    state.calls++;
    return new Promise((_, reject) => {
      if (init && init.signal) {
        init.signal.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.__kind = "timeout";
          reject(e);
        });
      }
    });
  };
  fn.state = state;
  return fn;
}

/** 构造一个直接抛网络错误的 mock */
export function mockFetchThrow() {
  const state = { calls: 0 };
  const fn = async () => {
    state.calls++;
    const e = new Error("connect ECONNREFUSED");
    e.__kind = "network";
    throw e;
  };
  fn.state = state;
  return fn;
}
