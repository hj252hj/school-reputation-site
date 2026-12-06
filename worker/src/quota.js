// 跨实例强一致配额计数：Durable Object 单实例串行处理，保证多 isolate 下计数不分裂。
// 背景：Worker 内存计数器在每个 isolate 各存一份，线上实测同一时刻能读到 13/5 与 0/0 交替，
// 多实例会把每日上限成倍放大，无法做到「超了就停、不超支」。
import { beijingDay } from './utils.js'
import { LIMITS } from './counter.js'

const STATE_KEY = 'quota'

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

/**
 * Durable Object：每天一份 { day, counts }，所有实例共用同一份。
 * 只暴露 take / peek / snapshot 三个操作，绝不回传任何密钥。
 */
export class QuotaDurableObject {
  constructor(state) {
    this.state = state
  }

  async load() {
    const day = beijingDay()
    const rec = (await this.state.storage.get(STATE_KEY)) || { day, counts: {} }
    // 跨日自动清零
    if (rec.day !== day) {
      rec.day = day
      rec.counts = {}
    }
    return rec
  }

  async fetch(request) {
    const url = new URL(request.url)
    const op = url.searchParams.get('op') || ''
    const kind = url.searchParams.get('kind') || ''
    const rec = await this.load()
    const limit = LIMITS[kind] || 0

    if (op === 'take') {
      const cur = Number(rec.counts[kind] || 0)
      // 达到上限后不再自增，返回 ok:false，调用方据此停调用
      if (limit <= 0 || cur >= limit) {
        return json({ ok: false, count: cur, limit, day: rec.day })
      }
      rec.counts[kind] = cur + 1
      await this.state.storage.put(STATE_KEY, rec)
      return json({ ok: true, count: rec.counts[kind], limit, day: rec.day })
    }

    if (op === 'peek') {
      return json({ count: Number(rec.counts[kind] || 0), limit, day: rec.day })
    }

    if (op === 'snapshot') {
      const out = {}
      for (const k of Object.keys(LIMITS)) {
        out[k] = { day: rec.day, count: Number(rec.counts[k] || 0), limit: LIMITS[k] }
      }
      return json(out)
    }

    return json({ error: 'unknown op' }, 400)
  }
}

/**
 * 客户端：与内存计数器同接口（take/peek/snapshot），但返回 Promise。
 * 调用方统一用 await，内存计数器返回值也能被 await 兼容。
 */
export function createQuotaCounter(namespace) {
  const call = async (op, kind) => {
    const stub = namespace.get(namespace.idFromName('global'))
    const qs = '?op=' + encodeURIComponent(op) + (kind ? '&kind=' + encodeURIComponent(kind) : '')
    const res = await stub.fetch('https://quota/' + qs)
    return res.json()
  }

  return {
    async take(kind) {
      const r = await call('take', kind)
      return r && r.ok === true
    },
    async peek(kind) {
      return call('peek', kind)
    },
    async snapshot() {
      return call('snapshot')
    },
  }
}
